const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const crypto = require('crypto');
const dns = require('dns');
const nodemailer = require('nodemailer');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');

// Priorizar IPv4 globalmente para evitar retrasos de 30-60s por timeouts de IPv6 al conectar a Gmail/SMTP desde servidores en la nube
if (typeof dns.setDefaultResultOrder === 'function') {
    try {
        dns.setDefaultResultOrder('ipv4first');
    } catch (e) {}
}

// Cargar variables de entorno desde .env (evita exponer credenciales en GitHub)
if (typeof process.loadEnvFile === 'function') {
    try {
        process.loadEnvFile();
    } catch (e) {
        // El archivo .env es opcional en tiempo de ejecución
    }
} else if (fs.existsSync(path.join(__dirname, '.env'))) {
    try {
        const envContent = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
        envContent.split(/\r?\n/).forEach(line => {
            const trimmed = line.trim();
            if (trimmed && !trimmed.startsWith('#')) {
                const idx = trimmed.indexOf('=');
                if (idx > -1) {
                    const k = trimmed.substring(0, idx).trim();
                    const v = trimmed.substring(idx + 1).trim().replace(/^['"](.*)['"]$/, '$1');
                    if (k && !process.env[k]) process.env[k] = v;
                }
            }
        });
    } catch (e) {
        console.warn('Advertencia al procesar .env:', e.message);
    }
}

// Protección global para que el proceso de Node.js nunca se caiga ante desconexiones momentáneas de red o promesas rechazadas
process.on('uncaughtException', (err) => {
    console.error('[PROTECCIÓN SERVIDOR - uncaughtException]:', err && err.message ? err.message : err);
});

process.on('unhandledRejection', (reason) => {
    console.error('[PROTECCIÓN SERVIDOR - unhandledRejection]:', reason && reason.message ? reason.message : reason);
});

const app = express();
app.use(express.json());
app.use(cors());

// Identificador único de arranque del servidor: cambia cada vez que se cierra/reinicia el servidor
const SERVER_BOOT_ID = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');

// Evitar caché del navegador en páginas HTML para que al cerrar y volver a abrir nunca regrese a vistas anteriores
function enviarIndexSinCache(req, res) {
    res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'Surrogate-Control': 'no-store'
    });
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
}

app.get('/', enviarIndexSinCache);
app.get('/index.html', enviarIndexSinCache);
app.get('/jueces', enviarIndexSinCache);
app.get('/profesores', enviarIndexSinCache);
app.get('/admin', enviarIndexSinCache);

app.use(express.static(path.join(__dirname, 'public'), {
    etag: false,
    lastModified: false,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
    }
}));

const uploadsDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname);
        cb(null, Date.now() + '-' + Math.round(Math.random() * 1E9) + ext);
    }
});

const upload = multer({ 
    storage: storage,
    fileFilter: (req, file, cb) => {
        if (file.mimetype === 'application/pdf') cb(null, true);
        else cb(new Error('Solo se permiten archivos PDF'));
    }
});

// Estado global de calificaciones del evento (sincronizado con la tabla configuracion_evento en BD)
let estadoCalificacionesCache = {
    abiertas: true,
    cerrado_en: null,
    updated_at: null
};
let estadoCalificacionesCacheTime = 0;

async function obtenerEstadoCalificaciones(forzarRecarga = false) {
    const ahora = Date.now();
    if (!forzarRecarga && estadoCalificacionesCacheTime > 0 && (ahora - estadoCalificacionesCacheTime < 3000)) {
        return estadoCalificacionesCache;
    }
    if (pool) {
        try {
            const [rows] = await pool.query(
                'SELECT calificaciones_abiertas, cerrado_en, updated_at FROM configuracion_evento WHERE id = 1 LIMIT 1'
            );
            if (rows.length > 0) {
                estadoCalificacionesCache = {
                    abiertas: Number(rows[0].calificaciones_abiertas) !== 0,
                    cerrado_en: rows[0].cerrado_en || null,
                    updated_at: rows[0].updated_at || null
                };
                estadoCalificacionesCacheTime = ahora;
                return estadoCalificacionesCache;
            }
        } catch (e) {}
    }
    return estadoCalificacionesCache;
}

async function actualizarEstadoCalificaciones(abiertas) {
    const estaAbierta = Boolean(abiertas);
    const ahoraFecha = estaAbierta ? null : new Date();

    if (pool) {
        try {
            await pool.query(
                `INSERT INTO configuracion_evento (id, calificaciones_abiertas, cerrado_en)
                 VALUES (1, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    calificaciones_abiertas = VALUES(calificaciones_abiertas),
                    cerrado_en = VALUES(cerrado_en)`,
                [estaAbierta ? 1 : 0, ahoraFecha]
            );
        } catch (dbErr) {
            if (dbErr && dbErr.code === 'ER_NO_SUCH_TABLE') {
                await pool.query(`
                    CREATE TABLE IF NOT EXISTS configuracion_evento (
                        id INT PRIMARY KEY DEFAULT 1,
                        calificaciones_abiertas TINYINT(1) NOT NULL DEFAULT 1,
                        cerrado_en DATETIME NULL,
                        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
                `);
                await pool.query(
                    `INSERT INTO configuracion_evento (id, calificaciones_abiertas, cerrado_en)
                     VALUES (1, ?, ?)
                     ON DUPLICATE KEY UPDATE
                        calificaciones_abiertas = VALUES(calificaciones_abiertas),
                        cerrado_en = VALUES(cerrado_en)`,
                    [estaAbierta ? 1 : 0, ahoraFecha]
                );
            } else {
                throw dbErr;
            }
        }
    }

    estadoCalificacionesCache = {
        abiertas: estaAbierta,
        cerrado_en: ahoraFecha ? ahoraFecha.toISOString() : null,
        updated_at: new Date().toISOString()
    };
    estadoCalificacionesCacheTime = Date.now();
    return estadoCalificacionesCache;
}

// Endpoint ligero para verificar si el servidor sigue activo o fue reiniciado
app.get('/api/estado-servidor', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const estadoCalif = await obtenerEstadoCalificaciones(false);
    res.json({
        activo: true,
        boot_id: SERVER_BOOT_ID,
        calificaciones_abiertas: estadoCalif.abiertas,
        cerrado_en: estadoCalif.cerrado_en
    });
});

// Helper para obtener la URL base del servidor (para incluir enlaces en los correos)
function obtenerUrlBase(req) {
    if (process.env.PUBLIC_URL && process.env.PUBLIC_URL.trim()) {
        return process.env.PUBLIC_URL.trim().replace(/\/+$/, '');
    }
    if (req && typeof req.get === 'function' && req.get('host')) {
        const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
        return `${proto}://${req.get('host')}`;
    }
    const port = process.env.PORT || 3000;
    return `http://localhost:${port}`;
}

// Helper para convertir nombres y apellidos a mayúscula inicial (Title Case)
function capitalizarNombre(str) {
    if (!str) return '';
    return str.replace(/\b([a-záéíóúñü])([a-záéíóúñü]*)/gi, (m, primera, resto) => {
        return primera.toUpperCase() + resto.toLowerCase();
    });
}

// Helper para convertir nombres de alumnos a MAYÚSCULAS COMPLETAS (Requerimiento: gabriel guerrero -> GABRIEL GUERRERO)
function convertirMayusculas(str) {
    if (!str) return '';
    return str.trim().toUpperCase();
}

// Helper para normalizar texto de carrera/área sin acentos ni mayúsculas
function normalizarTextoCarrera(str = '') {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
}

// Helper para unificar nombres de carreras combinadas o legadas (ej. Fisioterapia y CFD van juntas)
function normalizarCarreraIndividual(carreraRaw = '') {
    const limpia = String(carreraRaw || '').trim();
    if (!limpia) return '';
    const norm = normalizarTextoCarrera(limpia);
    if (norm === 'quimica' || norm === 'quimicas') return 'Químicas';
    if (norm === 'ingenieria biomedica' || norm === 'ing biomedica' || norm === 'ing. biomedica') {
        return 'Ingeniería Biomédica';
    }
    if (norm === 'ingenieria en biotecnologia' || norm === 'ingenieria biotecnologia' || norm === 'biotecnologia') {
        return 'Ingeniería en Biotecnología';
    }
    if (norm === 'quimico farmaceutico biotecnologo' || norm === 'qfbt') {
        return 'Químico Farmacéutico Biotecnólogo';
    }
    if (
        norm === 'fisioterapia' ||
        norm === 'fisiologia' ||
        norm === 'cfd' ||
        norm === 'fisioterapia y cfd' ||
        norm === 'fisiologia y cfd' ||
        norm === 'cfd y fisioterapia' ||
        norm === 'cfd y fisiologia' ||
        norm === 'fisioterapia/cfd' ||
        norm === 'fisioterapia - cfd' ||
        norm === 'fisiologia/cfd' ||
        norm === 'fisiologia - cfd'
    ) {
        return 'Fisioterapia y CFD';
    }
    return limpia;
}

// Helper para separar la lista de áreas/carreras de un profesor (soporta profesores multidisciplinarios sin límite de áreas)
function dividirCarrerasProfesor(carreraRaw = '') {
    if (!carreraRaw) return [];
    const listaCruda = Array.isArray(carreraRaw)
        ? carreraRaw.map(x => String(x || ''))
        : [String(carreraRaw || '')];

    const TOKEN_ARTE = '__TOKEN_ARTE_DISENO_ARQ__';
    const resultado = [];
    const vistos = new Set();

    for (const item of listaCruda) {
        const protegido = item.replace(/arte\s*,\s*dise[ñn]o\s*y\s*arquitectura/gi, TOKEN_ARTE);
        const partes = protegido.split(/[|;,]+/);
        for (const p of partes) {
            const restaurado = normalizarCarreraIndividual(
                p.replace(new RegExp(TOKEN_ARTE, 'g'), 'Arte, Diseño y Arquitectura').trim()
            );
            if (!restaurado) continue;
            const claveNorm = normalizarTextoCarrera(restaurado);
            if (claveNorm && !vistos.has(claveNorm)) {
                vistos.add(claveNorm);
                resultado.push(restaurado);
            }
        }
    }
    return resultado;
}

// Helper para formatear y guardar múltiples áreas/carreras separadas por " | "
function normalizarCarrerasMultiples(carreraRaw, valorDefecto = 'Ingeniería') {
    const lista = dividirCarrerasProfesor(carreraRaw);
    if (lista.length === 0) return valorDefecto;
    return lista.join(' | ');
}

// Helper para englobar una carrera individual dentro de su Área General (Vertical académica UVM)
function obtenerAreaGeneralIndividual(carreraRaw = '') {
    const c = normalizarTextoCarrera(carreraRaw);
    if (!c) return '';

    // 1. Hospitalidad y Turismo (antes que Negocios por "Administración Turística y Hotelera")
    if (
        c.includes('hospitalidad') ||
        c.includes('turis') ||
        c.includes('hotel') ||
        c.includes('gastronom') ||
        c.includes('culinari')
    ) {
        return 'Hospitalidad y Turismo';
    }

    // 2. Arte, Diseño y Arquitectura (antes que Ingeniería y Comunicación por "Diseño Industrial" y "Diseño y Comunicación Gráfica")
    if (
        c.includes('arte') ||
        c.includes('diseno') ||
        c.includes('arquitectura') ||
        c.includes('multimedia') ||
        c.includes('comunicacion grafica') ||
        c.includes('moda') ||
        c.includes('interiores')
    ) {
        return 'Arte, Diseño y Arquitectura';
    }

    // 3. Ciencias de la Salud (antes que Ingeniería por "Ingeniería Biomédica", "Ingeniería en Biotecnología", "Químicas" y "QFBT / Químico Farmacéutico Biotecnólogo")
    if (
        c.includes('salud') ||
        c.includes('medicin') ||
        c.includes('fisioterapi') ||
        c.includes('fisiologi') ||
        c.includes('nutricion') ||
        c.includes('enfermeri') ||
        c.includes('psicologi') ||
        c.includes('cfd') ||
        c.includes('cultura fisica') ||
        c.includes('deporte') ||
        c.includes('biomedic') ||
        c.includes('biotecnolog') ||
        (c.includes('quimic') && !c.includes('ingenier')) ||
        c.includes('odontologi') ||
        c.includes('dentista') ||
        c.includes('farmaceutic') ||
        c.includes('qfbt') ||
        c.includes('veterinari')
    ) {
        return 'Ciencias de la Salud';
    }

    // 4. Ingeniería (engloba Ingeniería general, Ingenierías, Mecatrónica, Sistemas, Industrial, etc.)
    if (
        c.includes('ingenier') ||
        c.includes('mecatronic') ||
        c.includes('sistemas') ||
        c.includes('computacion') ||
        c.includes('industrial') ||
        c.includes('civil') ||
        c.includes('software') ||
        c.includes('energia') ||
        c.includes('sustentable') ||
        c.includes('mecanic') ||
        c.includes('electronic') ||
        c.includes('telecomunicacion') ||
        c.includes('ambiental') ||
        c.includes('petrol') ||
        c.includes('datos') ||
        c.includes('quimic')
    ) {
        return 'Ingeniería';
    }

    // 5. Negocios (engloba Negocios, Administración de Negocios Internacionales, Administración de Empresa, Mercadotecnia, Comercio y Logística, Contaduría y Finanzas)
    if (
        c.includes('negocio') ||
        c.includes('administracion') ||
        c.includes('mercadotecnia') ||
        c.includes('marketing') ||
        c.includes('comercio') ||
        c.includes('logistica') ||
        c.includes('contaduria') ||
        c.includes('finanza') ||
        c.includes('economia') ||
        c.includes('actuaria') ||
        c.includes('direccion')
    ) {
        return 'Negocios';
    }

    // 6. Ciencias Sociales (engloba Ciencias Sociales, Ciencias de la Comunicación, Comunicación y Medios Digitales, Derecho, Relaciones Internacionales, etc.)
    if (
        c.includes('social') ||
        c.includes('comunicacion') ||
        c.includes('medios digitales') ||
        c.includes('derecho') ||
        c.includes('relaciones internacionales') ||
        c.includes('criminologi') ||
        c.includes('pedagogi') ||
        c.includes('educacion') ||
        c.includes('periodismo')
    ) {
        return 'Ciencias Sociales';
    }

    return String(carreraRaw || '').trim();
}

// Devuelve arreglo de todas las Áreas Generales a las que pertenece un profesor o cartel
function obtenerAreasGenerales(carreraRaw = '') {
    const partes = dividirCarrerasProfesor(carreraRaw);
    const areas = [];
    const vistos = new Set();
    for (const p of partes) {
        const area = obtenerAreaGeneralIndividual(p);
        const norm = normalizarTextoCarrera(area);
        if (norm && !vistos.has(norm)) {
            vistos.add(norm);
            areas.push(area);
        }
    }
    return areas;
}

// Devuelve texto con el Área General (o las Áreas Generales unidas por " | " si es multidisciplinario)
function obtenerAreaGeneral(carreraRaw = '') {
    const areas = obtenerAreasGenerales(carreraRaw);
    if (areas.length === 0) return '';
    return areas.join(' | ');
}

// Verifica si alguna de las áreas de un profesor coincide con el área del cartel (soporta profesores multidisciplinarios)
function sonCarrerasDeMismaArea(carreraProfesor, carreraCartel) {
    const areasProfe = obtenerAreasGenerales(carreraProfesor).map(normalizarTextoCarrera).filter(Boolean);
    const areasCartel = obtenerAreasGenerales(carreraCartel).map(normalizarTextoCarrera).filter(Boolean);
    if (areasProfe.length === 0 || areasCartel.length === 0) return false;
    return areasProfe.some(ap => areasCartel.includes(ap));
}

// Limpia asignaciones incompatibles por área (por ejemplo, si a un profesor de Ingeniería se le asignó por error un cartel de Negocios)
async function limpiarAsignacionesDeAreasIncompatibles() {
    if (!pool) return 0;
    try {
        const [asigs] = await pool.query(`
            SELECT a.id, p.carrera as profesor_carrera, c.carrera as cartel_carrera
            FROM asignaciones a
            JOIN profesores p ON a.profesor_id = p.id
            JOIN carteles c ON a.cartel_id = c.id
        `);
        let eliminadas = 0;
        for (const a of asigs) {
            if (!sonCarrerasDeMismaArea(a.profesor_carrera, a.cartel_carrera)) {
                await pool.query('DELETE FROM asignaciones WHERE id = ?', [a.id]);
                eliminadas++;
            }
        }
        return eliminadas;
    } catch (e) {
        return 0;
    }
}

// Helper para generar claves numéricas únicas de carteles según su nivel (Nivel 1 -> empieza con 1, Nivel 2 -> empieza con 2, Nivel 3 -> empieza con 3)
function generarClaveAleatoria(nivel = 1) {
    const n = [1, 2, 3].includes(Number(nivel)) ? Number(nivel) : 1;
    const sufijo = Math.floor(100 + Math.random() * 900); // 3 dígitos aleatorios (ej. 1042, 2385, 3910)
    return `${n}${sufijo}`;
}

// Helper para validar y normalizar un código manual de cartel (solo números y debe empezar con 1, 2 o 3 según el nivel)
function validarYNormalizarClaveManual(claveRaw, nivel = 1) {
    const n = [1, 2, 3].includes(Number(nivel)) ? Number(nivel) : 1;
    const texto = String(claveRaw || '').trim();
    if (!texto) return { ok: true, vacia: true, clave: '' };

    if (!/^\d+$/.test(texto)) {
        return {
            ok: false,
            error: `El código del cartel ahora solo puede llevar números (sin letras ni guiones) y para Nivel ${n} debe empezar con el número ${n} (ejemplo: ${n}01, ${n}45).`
        };
    }

    if (!texto.startsWith(String(n))) {
        return {
            ok: false,
            error: `Los carteles de Nivel ${n} deben tener un código numérico que empiece con el número ${n} (ejemplo: ${n}01, ${n}25).`
        };
    }

    return { ok: true, vacia: false, clave: texto };
}

// =========================================================================
// RÚBRICA OFICIAL PARA EVALUACIÓN DE CARTELES DE INVESTIGACIÓN (12 CRITERIOS)
// Estructurada para operar en escala de 1 a 5 estrellas con equivalencia en
// 3 niveles de desempeño y adaptable a escala de 3 niveles (escala_max: 3).
// =========================================================================
const RUBRICA_EVALUACION = {
    modo_escala: '5_estrellas', // Puede ajustarse a '3_niveles' (cambiando escala_max a 3)
    escala_max: 5,
    niveles_equivalencia: [
        {
            id: 'inicial',
            rango_5: [1, 2],
            valor_3: 1,
            etiqueta_5: '1 - 2 Estrellas',
            etiqueta_3: 'Nivel 1',
            nombre: 'Nivel Inicial',
            descripcion: 'Desempeño básico, poco delimitado, ausente o superficial.'
        },
        {
            id: 'intermedio',
            rango_5: [3, 4],
            valor_3: 2,
            etiqueta_5: '3 - 4 Estrellas',
            etiqueta_3: 'Nivel 2',
            nombre: 'Nivel Intermedio',
            descripcion: 'Desempeño claro, estructurado y funcional, con oportunidades de mejora.'
        },
        {
            id: 'avanzado',
            rango_5: [5, 5],
            valor_3: 3,
            etiqueta_5: '5 Estrellas',
            etiqueta_3: 'Nivel 3',
            nombre: 'Nivel Avanzado',
            descripcion: 'Desempeño excelente, riguroso, innovador, profundo y con alto impacto.'
        }
    ],
    criterios: [
        { id: 'r1', numero: 1, titulo: 'Problema de investigación', peso: 5, descripcion: 'Delimitación y contextualización de la problemática.' },
        { id: 'r2', numero: 2, titulo: 'Objetivos y justificación', peso: 10, descripcion: 'Claridad, enfoque estratégico e impacto de los objetivos.' },
        { id: 'r3', numero: 3, titulo: 'Marco teórico, citas y referencias', peso: 10, descripcion: 'Calidad de la literatura, citas y análisis crítico.' },
        { id: 'r4', numero: 4, titulo: 'Metodología', peso: 15, descripcion: 'Coherencia, validación y aplicación del diseño metodológico.' },
        { id: 'r5', numero: 5, titulo: 'Resultados', peso: 15, descripcion: 'Validez, solidez y completitud de los hallazgos.' },
        { id: 'r6', numero: 6, titulo: 'Aplicación del conocimiento', peso: 5, descripcion: 'Integración sólida de saberes previos y adquiridos.' },
        { id: 'r7', numero: 7, titulo: 'Análisis e interpretación', peso: 15, descripcion: 'Profundidad en el análisis crítico y discusión de datos.' },
        { id: 'r8', numero: 8, titulo: 'Resolución de problema real', peso: 5, descripcion: 'Relevancia y vigencia de la problemática abordada.' },
        { id: 'r9', numero: 9, titulo: 'Impacto y transferencia', peso: 10, descripcion: 'Propuesta de producto, prototipo o transferencia del conocimiento.' },
        { id: 'r10', numero: 10, titulo: 'Originalidad e innovación', peso: 10, descripcion: 'Valor agregado y elementos novedosos del proyecto.' },
        { id: 'r11', numero: 11, titulo: 'Presentación visual', peso: 5, descripcion: 'Diseño del cartel (organización, atractivo visual y claridad).' },
        { id: 'r12', numero: 12, titulo: 'Comunicación oral y dominio', peso: 5, descripcion: 'Claridad, seguridad y dominio del tema al exponer.' }
    ]
};

function calcularPuntajeRubrica(datos) {
    const maxEscala = RUBRICA_EVALUACION.escala_max;
    const valores = {};
    const sumaTotalPesos = RUBRICA_EVALUACION.criterios.reduce((acc, c) => acc + (Number(c.peso) || 0), 0) || 100;
    let sumaPonderadaEstrellas = 0;

    for (const crit of RUBRICA_EVALUACION.criterios) {
        const raw = datos[crit.id];
        const val = (raw === '' || raw === null || raw === undefined) ? NaN : parseInt(raw, 10);
        if (isNaN(val) || val < 0 || val > maxEscala) {
            return {
                valido: false,
                error: `El criterio "${crit.numero}. ${crit.titulo}" debe calificarse en la escala de 0 a ${maxEscala}.`
            };
        }
        valores[crit.id] = val;
        sumaPonderadaEstrellas += val * (crit.peso / sumaTotalPesos);
    }

    const estrellasPonderadas = Math.round(sumaPonderadaEstrellas * 100) / 100;
    const calificacionPonderada100 = Math.round(((sumaPonderadaEstrellas / maxEscala) * 100) * 100) / 100;

    return {
        valido: true,
        escala_max: maxEscala,
        valores,
        estrellas_ponderadas: estrellasPonderadas,
        puntaje_total: calificacionPonderada100
    };
}

app.get('/api/rubrica', (req, res) => {
    res.json(RUBRICA_EVALUACION);
});

// Caché de configuración y transporter SMTP con pool de conexiones para envío instantáneo
let smtpConfigCache = null;
let smtpConfigCacheTime = 0;
let smtpTransporterPool = null;
let smtpTransporterKey = '';
let smtpTcpBloqueadoEnServidor = false;

function invalidarCacheSmtp() {
    smtpConfigCache = null;
    smtpConfigCacheTime = 0;
    smtpTcpBloqueadoEnServidor = false;
    if (smtpTransporterPool && typeof smtpTransporterPool.close === 'function') {
        try { smtpTransporterPool.close(); } catch (e) {}
    }
    smtpTransporterPool = null;
    smtpTransporterKey = '';
}

// Helper para obtener la configuración SMTP activa (primero desde la base de datos configurada en el Panel Admin y luego desde .env)
async function obtenerConfiguracionSmtp(forzarRecarga = false) {
    const ahora = Date.now();
    if (!forzarRecarga && smtpConfigCache && (ahora - smtpConfigCacheTime < 60000)) {
        return smtpConfigCache;
    }

    let dbCfg = null;
    if (pool) {
        try {
            const [rows] = await pool.query('SELECT * FROM configuracion_smtp WHERE id = 1 LIMIT 1');
            if (rows.length > 0 && ((rows[0].smtp_user && rows[0].smtp_pass) || rows[0].webhook_url)) {
                dbCfg = rows[0];
            }
        } catch (e) {}
    }

    const rawUser = dbCfg ? dbCfg.smtp_user : (process.env.SMTP_USER || '');
    const rawPass = dbCfg ? dbCfg.smtp_pass : (process.env.SMTP_PASS || '');
    const rawHost = dbCfg ? dbCfg.smtp_host : (process.env.SMTP_HOST || '');
    const rawPort = dbCfg ? dbCfg.smtp_port : (process.env.SMTP_PORT || '');
    const rawFrom = dbCfg ? dbCfg.smtp_from : (process.env.SMTP_FROM || '');
    const rawWebhook = (dbCfg && dbCfg.webhook_url) ? dbCfg.webhook_url : (process.env.SMTP_WEBHOOK_URL || '');

    const smtpUser = (rawUser || '').trim();
    const smtpPass = (rawPass || '').trim().replace(/\s+/g, '');
    const webhookUrl = (rawWebhook || '').trim();
    let smtpHost = (rawHost || 'smtp.gmail.com').trim();
    if (smtpUser.toLowerCase().endsWith('@gmail.com')) {
        smtpHost = 'smtp.gmail.com';
    }
    const smtpPort = parseInt(rawPort) || 465;
    const smtpSecure = process.env.SMTP_SECURE === 'true' || smtpPort === 465;
    const smtpFrom = (rawFrom && rawFrom.trim()) ? rawFrom.trim() : `"Sistema de Carteles UVM" <${smtpUser || 'notificaciones@uvm.edu.mx'}>`;

    const resultado = {
        smtpHost,
        smtpPort,
        smtpSecure,
        smtpUser,
        smtpPass,
        smtpFrom,
        webhookUrl,
        configurado: Boolean(webhookUrl || (smtpUser && smtpPass)),
        origen: dbCfg ? 'panel_admin' : ((webhookUrl || (smtpUser && smtpPass)) ? 'env' : 'ninguno')
    };

    smtpConfigCache = resultado;
    smtpConfigCacheTime = ahora;
    return resultado;
}

function obtenerTransporterSmtp(cfg, puertoOverride = null) {
    const port = puertoOverride || cfg.smtpPort || 465;
    const secure = (port === 465);
    const key = `${cfg.smtpHost}:${port}:${cfg.smtpUser}:${cfg.smtpPass}`;

    if (!puertoOverride && smtpTransporterPool && smtpTransporterKey === key) {
        return smtpTransporterPool;
    }

    const nuevoTransporter = nodemailer.createTransport({
        pool: false,
        host: cfg.smtpHost,
        port,
        secure,
        requireTLS: port === 587,
        family: 4, // Forzar IPv4 para evitar retrasos de 30s+ por IPv6 en contenedores cloud
        connectionTimeout: 2200,
        greetingTimeout: 2200,
        socketTimeout: 4000,
        auth: {
            user: cfg.smtpUser,
            pass: cfg.smtpPass
        },
        tls: {
            rejectUnauthorized: false
        }
    });

    if (!puertoOverride) {
        smtpTransporterPool = nuevoTransporter;
        smtpTransporterKey = key;
    }
    return nuevoTransporter;
}

// Helper para normalizar números de teléfono celular (México +52 por defecto para WhatsApp si son 10 dígitos)
function normalizarTelefono(raw) {
    if (!raw) return '';
    const limpio = String(raw).replace(/[^\d+]/g, '');
    return limpio;
}

function obtenerTelefonoParaWhatsApp(telefonoLimpio) {
    const soloDigitos = String(telefonoLimpio || '').replace(/\D/g, '');
    if (!soloDigitos) return '';
    if (soloDigitos.length === 10) {
        return `52${soloDigitos}`;
    }
    return soloDigitos;
}

// Helper para generar los datos y enlaces de SMS directo / WhatsApp en 1 clic (instantáneo, sin demoras de red)
function generarDatosSmsCuenta({ telefono, email, nombre, matricula, password, rol, carrera, nivel_asignado, baseUrl }) {
    const urlServidor = (baseUrl || process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
    const enlaceAcceso = rol === 'profesor'
        ? `${urlServidor}/jueces?usuario=${encodeURIComponent(matricula)}${password ? `&pass=${encodeURIComponent(password)}` : ''}`
        : (rol === 'admin' ? `${urlServidor}/admin` : `${urlServidor}/`);

    const telLimpio = normalizarTelefono(telefono || email || '');
    const telWa = obtenerTelefonoParaWhatsApp(telLimpio);

    const textoSms = rol === 'profesor'
        ? `UVM Carteles — Estimado(a) ${nombre}, le compartimos sus credenciales de acceso como Juez Evaluador (${carrera || 'General'}):\n\nUsuario: ${matricula}\nContraseña: ${password}\nEnlace de acceso personalizado: ${enlaceAcceso}\n\nAviso: Este enlace es personal e intransferible, ya que incluye su usuario y contraseña precargados; por favor no lo comparta con otros profesores.\n\nNota importante: Le informamos que las evaluaciones darán inicio a las 11:00 a. m. Agradecemos de antemano su valiosa participación.`
        : `UVM Carteles — Estimado(a) ${nombre}, le compartimos sus credenciales de acceso al sistema:\n\nUsuario: ${matricula}\nContraseña: ${password}\nEnlace de acceso: ${enlaceAcceso}\n\nNota importante: Le informamos que las evaluaciones darán inicio a las 11:00 a. m.`;

    const bodyEncoded = encodeURIComponent(textoSms);
    const smsUrl = telLimpio ? `sms:${telLimpio}?body=${bodyEncoded}` : `sms:?body=${bodyEncoded}`;
    const whatsappUrl = telWa ? `https://wa.me/${telWa}?text=${bodyEncoded}` : `https://wa.me/?text=${bodyEncoded}`;

    return {
        enviado: false,
        listo_sms: Boolean(telLimpio),
        telefono: telLimpio,
        enlace_acceso: enlaceAcceso,
        mensaje_sms: textoSms,
        sms_url: smsUrl,
        whatsapp_url: whatsappUrl,
        datos_cuenta: {
            nombre,
            matricula,
            password,
            telefono: telLimpio,
            email: telLimpio,
            rol: rol || 'profesor',
            carrera: carrera || 'General',
            nivel_asignado: nivel_asignado || 1,
            enlace_acceso: enlaceAcceso,
            mensaje_sms: textoSms,
            sms_url: smsUrl,
            whatsapp_url: whatsappUrl
        }
    };
}

let pool;
async function conectarBD() {
    const dbHost = process.env.DB_HOST || 'localhost';
    const dbPort = parseInt(process.env.DB_PORT) || (dbHost.includes('tidb') ? 4000 : 3306);
    const dbSslEnv = (process.env.DB_SSL || '').toLowerCase().trim();

    // Configuración SSL (exigida obligatoriamente por TiDB Cloud)
    let sslConfig = undefined;
    if (dbSslEnv === 'true' || dbSslEnv === '1' || dbSslEnv === 'yes') {
        sslConfig = { rejectUnauthorized: true, minVersion: 'TLSv1.2' };
    } else if (dbSslEnv === 'false' || dbSslEnv === '0' || dbSslEnv === 'no') {
        sslConfig = undefined;
    } else if (dbHost !== 'localhost' && dbHost !== '127.0.0.1') {
        // En conexiones remotas / TiDB Cloud, habilitar SSL automáticamente
        sslConfig = { rejectUnauthorized: true, minVersion: 'TLSv1.2' };
    }

    const poolConfig = {
        host: dbHost,
        port: dbPort,
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || 'evaluaciones_db',
        waitForConnections: true,
        connectionLimit: 15,
        maxIdle: 10,
        idleTimeout: 60000,
        queueLimit: 0,
        enableKeepAlive: true,
        keepAliveInitialDelay: 10000,
        connectTimeout: 20000
    };

    if (sslConfig) {
        poolConfig.ssl = sslConfig;
    }

    pool = mysql.createPool(process.env.DATABASE_URL || poolConfig);
    console.log(`Conectando a la base de datos (${dbHost}:${dbPort}${sslConfig ? ' con SSL/TLS' : ''})`);

    await asegurarEsquemaYColumnas();
}

let esquemaVerificado = false;
async function asegurarEsquemaYColumnas() {
    if (!pool) return;

    // Verificar conectividad a MySQL / TiDB antes de correr migraciones
    try {
        await pool.query('SELECT 1');
    } catch (connErr) {
        if (connErr.code === 'ER_BAD_DB_ERROR' && !process.env.DATABASE_URL) {
            try {
                const dbName = process.env.DB_NAME || 'evaluaciones_db';
                const tempConn = await mysql.createConnection({
                    host: process.env.DB_HOST || 'localhost',
                    port: parseInt(process.env.DB_PORT) || 3306,
                    user: process.env.DB_USER || 'root',
                    password: process.env.DB_PASSWORD || ''
                });
                await tempConn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
                await tempConn.end();
                console.log(`[OK] Base de datos '${dbName}' creada automáticamente.`);
            } catch (dbCreateErr) {
                console.warn('[AVISO BD] Error al crear base de datos:', dbCreateErr.message || dbCreateErr.code);
                return;
            }
        } else {
            const detalle = connErr.message || connErr.code || 'Error de conexión';
            console.warn(`[AVISO BD] No hay conexión activa con MySQL (${detalle}). Verifica que MySQL esté iniciado en XAMPP o revisa tu .env.`);
            return;
        }
    }

    // 0. Asegurar todas las tablas base si no existen
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS profesores (
                id INT AUTO_INCREMENT PRIMARY KEY,
                nombre VARCHAR(250) NOT NULL,
                email VARCHAR(150) NULL,
                carrera VARCHAR(100) NOT NULL DEFAULT 'Ingeniería',
                nivel_asignado INT DEFAULT 1,
                password VARCHAR(255) NOT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    } catch (e) {}

    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS carteles (
                id INT AUTO_INCREMENT PRIMARY KEY,
                usuario_id INT NULL,
                nombre_equipo VARCHAR(250) NULL,
                participantes TEXT NULL,
                carrera VARCHAR(100) NOT NULL,
                semestre INT NULL DEFAULT 1,
                nivel INT NOT NULL DEFAULT 1,
                titulo_cartel VARCHAR(255) NOT NULL,
                clave VARCHAR(50) NULL,
                archivo_url TEXT NULL,
                profesor_asesor_id INT NULL,
                profesores_asesores_ids TEXT NULL,
                profesores_asesores_nombres TEXT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    } catch (e) {}

    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS asignaciones (
                id INT AUTO_INCREMENT PRIMARY KEY,
                cartel_id INT NOT NULL,
                profesor_id INT NOT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    } catch (e) {}

    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS evaluaciones (
                id INT AUTO_INCREMENT PRIMARY KEY,
                cartel_id INT NOT NULL,
                profesor_id INT NOT NULL,
                r1 INT NOT NULL DEFAULT 0,
                r2 INT NOT NULL DEFAULT 0,
                r3 INT NOT NULL DEFAULT 0,
                r4 INT NOT NULL DEFAULT 0,
                r5 INT NOT NULL DEFAULT 0,
                r6 INT NOT NULL DEFAULT 0,
                r7 INT NOT NULL DEFAULT 0,
                r8 INT NOT NULL DEFAULT 0,
                r9 INT NOT NULL DEFAULT 0,
                r10 INT NOT NULL DEFAULT 0,
                r11 INT NOT NULL DEFAULT 0,
                r12 INT NOT NULL DEFAULT 0,
                escala_max INT NOT NULL DEFAULT 5,
                estrellas_ponderadas DECIMAL(6,2) NOT NULL DEFAULT 0,
                puntaje_total DECIMAL(6,2) NOT NULL DEFAULT 0,
                comentarios TEXT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    } catch (e) {}

    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS usuarios (
                id INT AUTO_INCREMENT PRIMARY KEY,
                nombre VARCHAR(250) NOT NULL,
                matricula VARCHAR(100) UNIQUE NOT NULL,
                email VARCHAR(150) NULL,
                password VARCHAR(255) NOT NULL,
                rol ENUM('estudiante', 'profesor', 'admin') NOT NULL DEFAULT 'estudiante',
                carrera VARCHAR(100) NOT NULL DEFAULT 'Ingeniería',
                semestre INT DEFAULT 1,
                nivel_asignado INT DEFAULT 1,
                profesor_id INT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    } catch (e) {}

    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS configuracion_smtp (
                id INT PRIMARY KEY DEFAULT 1,
                smtp_host VARCHAR(150) NOT NULL DEFAULT 'smtp.gmail.com',
                smtp_port INT NOT NULL DEFAULT 587,
                smtp_user VARCHAR(150) NOT NULL DEFAULT '',
                smtp_pass VARCHAR(255) NOT NULL DEFAULT '',
                smtp_from VARCHAR(200) NULL,
                webhook_url TEXT NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
        try {
            const [wCols] = await pool.query("SHOW COLUMNS FROM configuracion_smtp LIKE 'webhook_url'");
            if (wCols.length === 0) {
                await pool.query("ALTER TABLE configuracion_smtp ADD COLUMN webhook_url TEXT NULL");
            }
        } catch (ew) {
            try { await pool.query("ALTER TABLE configuracion_smtp ADD COLUMN webhook_url TEXT NULL"); } catch (ew2) {}
        }
        // Si existen variables en .env y la tabla está vacía, sincronizarlas inicialmente
        const envUser = (process.env.SMTP_USER || '').trim();
        const envPass = (process.env.SMTP_PASS || '').trim();
        const envWebhook = (process.env.SMTP_WEBHOOK_URL || '').trim() || null;
        if ((envUser && envPass) || envWebhook) {
            const [cfgRows] = await pool.query('SELECT id FROM configuracion_smtp WHERE id = 1');
            if (cfgRows.length === 0) {
                const envHost = (process.env.SMTP_HOST || (envUser.toLowerCase().endsWith('@gmail.com') ? 'smtp.gmail.com' : 'smtp.office365.com')).trim();
                const envPort = parseInt(process.env.SMTP_PORT) || 587;
                const envFrom = (process.env.SMTP_FROM || '').trim() || null;
                await pool.query(
                    'INSERT INTO configuracion_smtp (id, smtp_host, smtp_port, smtp_user, smtp_pass, smtp_from, webhook_url) VALUES (1, ?, ?, ?, ?, ?, ?)',
                    [envHost, envPort, envUser, envPass, envFrom, envWebhook]
                );
            }
        }
    } catch (e) {}

    // Tabla de configuración general del evento (cierre / apertura de calificaciones)
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS configuracion_evento (
                id INT PRIMARY KEY DEFAULT 1,
                calificaciones_abiertas TINYINT(1) NOT NULL DEFAULT 1,
                cerrado_en DATETIME NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
        const [evRows] = await pool.query('SELECT calificaciones_abiertas, cerrado_en, updated_at FROM configuracion_evento WHERE id = 1 LIMIT 1');
        if (evRows.length === 0) {
            await pool.query('INSERT INTO configuracion_evento (id, calificaciones_abiertas, cerrado_en) VALUES (1, 1, NULL)');
            estadoCalificacionesCache = { abiertas: true, cerrado_en: null, updated_at: new Date().toISOString() };
        } else {
            estadoCalificacionesCache = {
                abiertas: Number(evRows[0].calificaciones_abiertas) !== 0,
                cerrado_en: evRows[0].cerrado_en || null,
                updated_at: evRows[0].updated_at || null
            };
        }
        estadoCalificacionesCacheTime = Date.now();
    } catch (e) {}

    // 1. Asegurar columnas email y telefono en usuarios
    try {
        const [uEmailCols] = await pool.query("SHOW COLUMNS FROM usuarios LIKE 'email'");
        if (uEmailCols.length === 0) {
            await pool.query("ALTER TABLE usuarios ADD COLUMN email VARCHAR(150) NULL");
        }
    } catch (e) {
        try { await pool.query("ALTER TABLE usuarios ADD COLUMN email VARCHAR(150) NULL"); } catch (e2) {}
    }

    try {
        const [uTelCols] = await pool.query("SHOW COLUMNS FROM usuarios LIKE 'telefono'");
        if (uTelCols.length === 0) {
            await pool.query("ALTER TABLE usuarios ADD COLUMN telefono VARCHAR(30) NULL");
            console.log('[OK] Columna telefono agregada a usuarios');
        }
    } catch (e) {
        try { await pool.query("ALTER TABLE usuarios ADD COLUMN telefono VARCHAR(30) NULL"); } catch (e2) {}
    }

    // 2. Asegurar columnas email, telefono y carrera en profesores
    try {
        const [pEmailCols] = await pool.query("SHOW COLUMNS FROM profesores LIKE 'email'");
        if (pEmailCols.length === 0) {
            await pool.query("ALTER TABLE profesores ADD COLUMN email VARCHAR(150) NULL");
        }
    } catch (e) {
        try { await pool.query("ALTER TABLE profesores ADD COLUMN email VARCHAR(150) NULL"); } catch (e2) {}
    }

    try {
        const [pTelCols] = await pool.query("SHOW COLUMNS FROM profesores LIKE 'telefono'");
        if (pTelCols.length === 0) {
            await pool.query("ALTER TABLE profesores ADD COLUMN telefono VARCHAR(30) NULL");
            console.log('[OK] Columna telefono agregada a profesores');
        }
    } catch (e) {
        try { await pool.query("ALTER TABLE profesores ADD COLUMN telefono VARCHAR(30) NULL"); } catch (e2) {}
    }

    try {
        const [pCols] = await pool.query("SHOW COLUMNS FROM profesores LIKE 'carrera'");
        if (pCols.length === 0) {
            await pool.query("ALTER TABLE profesores ADD COLUMN carrera TEXT NOT NULL");
            console.log('[OK] Columna carrera agregada a profesores');
        } else {
            await pool.query("ALTER TABLE profesores MODIFY COLUMN carrera TEXT NOT NULL");
        }
    } catch (e) {}

    try {
        await pool.query("ALTER TABLE usuarios MODIFY COLUMN carrera TEXT NULL");
    } catch (e) {}

    // 3. Asegurar columnas en carteles
    try {
        const [cPart] = await pool.query("SHOW COLUMNS FROM carteles LIKE 'participantes'");
        if (cPart.length === 0) {
            await pool.query("ALTER TABLE carteles ADD COLUMN participantes TEXT NULL");
        }
    } catch (e) {}

    try {
        const [cClave] = await pool.query("SHOW COLUMNS FROM carteles LIKE 'clave'");
        if (cClave.length === 0) {
            await pool.query("ALTER TABLE carteles ADD COLUMN clave VARCHAR(50) NULL");
        }
    } catch (e) {}

    try {
        const [uCols] = await pool.query("SHOW COLUMNS FROM carteles LIKE 'usuario_id'");
        if (uCols.length === 0) {
            await pool.query("ALTER TABLE carteles ADD COLUMN usuario_id INT NULL");
        }
    } catch (e) {}

    try {
        await pool.query("ALTER TABLE carteles MODIFY COLUMN semestre INT NULL DEFAULT 1");
    } catch (e) {}

    try {
        const [asIdsCols] = await pool.query("SHOW COLUMNS FROM carteles LIKE 'profesores_asesores_ids'");
        if (asIdsCols.length === 0) {
            await pool.query("ALTER TABLE carteles ADD COLUMN profesores_asesores_ids TEXT NULL");
        }
    } catch (e) {
        try { await pool.query("ALTER TABLE carteles ADD COLUMN profesores_asesores_ids TEXT NULL"); } catch (e2) {}
    }

    try {
        const [asNomCols] = await pool.query("SHOW COLUMNS FROM carteles LIKE 'profesores_asesores_nombres'");
        if (asNomCols.length === 0) {
            await pool.query("ALTER TABLE carteles ADD COLUMN profesores_asesores_nombres TEXT NULL");
        }
    } catch (e) {
        try { await pool.query("ALTER TABLE carteles ADD COLUMN profesores_asesores_nombres TEXT NULL"); } catch (e2) {}
    }

    // Sincronizar nombres de asesores en carteles previos que solo tenían profesor_asesor_id
    try {
        const [cartelesConAsesorUnico] = await pool.query(`
            SELECT c.id, c.profesor_asesor_id, p.nombre as asesor_nombre
            FROM carteles c
            JOIN profesores p ON p.id = c.profesor_asesor_id
            WHERE c.profesor_asesor_id IS NOT NULL
              AND (c.profesores_asesores_nombres IS NULL OR c.profesores_asesores_nombres = '')
        `);
        for (const c of cartelesConAsesorUnico) {
            await pool.query(
                "UPDATE carteles SET profesores_asesores_ids = ?, profesores_asesores_nombres = ? WHERE id = ?",
                [String(c.profesor_asesor_id), c.asesor_nombre.toUpperCase(), c.id]
            );
        }
    } catch (e) {}

    // 4. Asegurar claves numéricas por nivel (1, 2 o 3) y participantes en carteles existentes
    try {
        const [existentes] = await pool.query("SELECT id, nivel, nombre_equipo, clave, participantes FROM carteles");
        for (const c of existentes) {
            const niv = [1, 2, 3].includes(Number(c.nivel)) ? Number(c.nivel) : 1;
            const claveActual = String(c.clave || '').trim();
            const esClaveNumericaValida = /^\d+$/.test(claveActual) && claveActual.startsWith(String(niv));
            let nuevaClave = claveActual;

            if (!esClaveNumericaValida) {
                // Si tenía formato antiguo (ej. CART-101), extraer dígitos si existen o generar aleatorio con prefijo de nivel
                const digitosPrevios = claveActual.replace(/\D/g, '');
                if (digitosPrevios) {
                    nuevaClave = digitosPrevios.startsWith(String(niv)) ? digitosPrevios : `${niv}${digitosPrevios}`;
                } else {
                    nuevaClave = generarClaveAleatoria(niv);
                }
                let dup = true;
                while (dup) {
                    const [dRows] = await pool.query("SELECT id FROM carteles WHERE clave = ? AND id != ?", [nuevaClave, c.id]);
                    if (dRows.length === 0) dup = false;
                    else nuevaClave = generarClaveAleatoria(niv);
                }
            }

            const nuevosPart = (c.participantes || c.nombre_equipo || '').toUpperCase();
            if (nuevaClave !== claveActual || nuevosPart !== (c.participantes || '')) {
                await pool.query("UPDATE carteles SET clave = ?, participantes = ? WHERE id = ?", [nuevaClave, nuevosPart, c.id]);
            }
        }
    } catch (e) {}

    // 5. Asegurar las 12 columnas de la Rúbrica (r1 a r12), escala_max, estrellas_ponderadas y puntaje_total en evaluaciones
    try {
        const [evalCols] = await pool.query("SHOW COLUMNS FROM evaluaciones");
        const nombresCols = new Set(evalCols.map(c => c.Field));

        for (let i = 1; i <= 12; i++) {
            const col = `r${i}`;
            if (!nombresCols.has(col)) {
                await pool.query(`ALTER TABLE evaluaciones ADD COLUMN ${col} INT NOT NULL DEFAULT 0`);
            }
        }

        if (!nombresCols.has('escala_max')) {
            await pool.query("ALTER TABLE evaluaciones ADD COLUMN escala_max INT NOT NULL DEFAULT 5");
        }
        if (!nombresCols.has('estrellas_ponderadas')) {
            await pool.query("ALTER TABLE evaluaciones ADD COLUMN estrellas_ponderadas DECIMAL(6,2) NOT NULL DEFAULT 0");
        }
        if (!nombresCols.has('comentarios')) {
            await pool.query("ALTER TABLE evaluaciones ADD COLUMN comentarios TEXT NULL");
        }

        const colPuntaje = evalCols.find(c => c.Field === 'puntaje_total');
        if (!colPuntaje) {
            await pool.query("ALTER TABLE evaluaciones ADD COLUMN puntaje_total DECIMAL(6,2) NOT NULL DEFAULT 0");
        } else if ((colPuntaje.Extra && colPuntaje.Extra.toUpperCase().includes('GENERATED')) || !String(colPuntaje.Type).toLowerCase().includes('decimal')) {
            try {
                await pool.query("ALTER TABLE evaluaciones DROP COLUMN puntaje_total");
                await pool.query("ALTER TABLE evaluaciones ADD COLUMN puntaje_total DECIMAL(6,2) NOT NULL DEFAULT 0");
            } catch (eDrop) {
                try {
                    await pool.query("ALTER TABLE evaluaciones MODIFY COLUMN puntaje_total DECIMAL(6,2) NOT NULL DEFAULT 0");
                } catch (eMod) {}
            }
        }
    } catch (e) {}

    // 5b. Normalizar carreras actualizadas en BD ("Fisioterapia y CFD", "Químicas")
    try {
        const [profesNorm] = await pool.query(
            "SELECT id, carrera FROM profesores WHERE LOWER(carrera) LIKE '%fisiot%' OR LOWER(carrera) LIKE '%fisiol%' OR LOWER(carrera) LIKE '%cfd%' OR LOWER(carrera) LIKE '%qu%mic%'"
        );
        for (const p of profesNorm) {
            const nuevaCar = normalizarCarrerasMultiples(p.carrera, 'Ingeniería');
            if (nuevaCar !== p.carrera) {
                await pool.query('UPDATE profesores SET carrera = ? WHERE id = ?', [nuevaCar, p.id]);
            }
        }

        const [usuariosNorm] = await pool.query(
            "SELECT id, rol, carrera FROM usuarios WHERE LOWER(COALESCE(carrera, '')) LIKE '%fisiot%' OR LOWER(COALESCE(carrera, '')) LIKE '%fisiol%' OR LOWER(COALESCE(carrera, '')) LIKE '%cfd%' OR LOWER(COALESCE(carrera, '')) LIKE '%qu%mic%'"
        );
        for (const u of usuariosNorm) {
            const nuevaCar = u.rol === 'profesor'
                ? normalizarCarrerasMultiples(u.carrera, 'Ingeniería')
                : normalizarCarreraIndividual(u.carrera);
            if (nuevaCar && nuevaCar !== u.carrera) {
                await pool.query('UPDATE usuarios SET carrera = ? WHERE id = ?', [nuevaCar, u.id]);
            }
        }

        const [cartelesNorm] = await pool.query(
            "SELECT id, carrera FROM carteles WHERE LOWER(carrera) LIKE '%fisiot%' OR LOWER(carrera) LIKE '%fisiol%' OR LOWER(carrera) LIKE '%cfd%' OR LOWER(carrera) LIKE '%qu%mic%'"
        );
        for (const c of cartelesNorm) {
            const nuevaCar = normalizarCarreraIndividual(c.carrera);
            if (nuevaCar && nuevaCar !== c.carrera) {
                await pool.query('UPDATE carteles SET carrera = ? WHERE id = ?', [nuevaCar, c.id]);
            }
        }
    } catch (e) {}

    // 6. Sincronizar bidireccionalmente profesores <-> usuarios
    await sincronizarProfesoresYUsuarios();

    // 7. ADMIN DE RESPALDO DESDE .env (Solo se crea si NO existe ningún administrador en la BD y están definidas las variables en .env)
    try {
        const [[{ totalAdmins }]] = await pool.query("SELECT COUNT(*) as totalAdmins FROM usuarios WHERE rol = 'admin'");
        const adminUserEnv = (process.env.ADMIN_USER || '').trim();
        const adminPassEnv = (process.env.ADMIN_PASSWORD || '').trim();
        if (totalAdmins === 0 && adminUserEnv && adminPassEnv) {
            await pool.query(
                "INSERT INTO usuarios (nombre, matricula, telefono, email, password, rol, carrera, nivel_asignado) VALUES ('ADMINISTRADOR PREDETERMINADO', ?, NULL, 'admin@uvmnet.edu', ?, 'admin', 'General', 1)",
                [adminUserEnv, adminPassEnv]
            );
            console.log(`[OK] No había administradores; se creó el administrador de respaldo desde .env -> Usuario: ${adminUserEnv}`);
        }
    } catch (e) {
        console.warn('Error al verificar admin de respaldo:', e.message || e.code);
    }

    // 8. Limpiar cualquier asignación previa entre áreas incompatibles
    try {
        await limpiarAsignacionesDeAreasIncompatibles();
    } catch (e) {}

    esquemaVerificado = true;
    console.log('[OK] Esquema y columna telefono (SMS directo) verificados correctamente.');
}

conectarBD();

// Middleware que garantiza que las columnas estén creadas antes de procesar peticiones API
app.use('/api', async (req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.set('X-Server-Boot-Id', SERVER_BOOT_ID);
    if (!esquemaVerificado && pool) {
        try {
            await asegurarEsquemaYColumnas();
        } catch (e) {}
    }
    next();
});

// --- ENDPOINTS AUTENTICACIÓN Y GESTIÓN DE USUARIOS ---

// Registro general de usuarios (Alumnos con número de celular / teléfono, registro instantáneo)
app.post('/api/registro', async (req, res) => {
    try {
        const { nombre, matricula, telefono, celular, email, password, carrera, semestre } = req.body;
        
        if (!nombre || !matricula || !password) {
            return res.status(400).json({ error: "Nombre completo, matrícula/usuario y contraseña son obligatorios." });
        }

        // Requerimiento: todas las letras se hacen mayúsculas (ej. gabriel guerrero -> GABRIEL GUERRERO)
        const nombreMayus = convertirMayusculas(nombre);
        const mat = matricula.trim();
        const telVal = normalizarTelefono(telefono || celular || email || '') || null;
        const pass = password.trim();
        const carreraVal = (carrera && carrera.trim()) ? normalizarCarreraIndividual(carrera) : 'Ingeniería';
        const semVal = parseInt(semestre) || 1;

        // Verificar si la matrícula o usuario ya existe
        const [existente] = await pool.query('SELECT id FROM usuarios WHERE LOWER(TRIM(matricula)) = LOWER(?)', [mat]);
        if (existente.length > 0) {
            return res.status(400).json({ error: "Esa matrícula o usuario ya se encuentra registrado." });
        }

        const [result] = await pool.query(
            'INSERT INTO usuarios (nombre, matricula, telefono, email, password, rol, carrera, semestre) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [nombreMayus, mat, telVal, telVal, pass, 'estudiante', carreraVal, semVal]
        );

        const infoSms = generarDatosSmsCuenta({
            telefono: telVal,
            nombre: nombreMayus,
            matricula: mat,
            password: pass,
            rol: 'estudiante',
            carrera: carreraVal,
            nivel_asignado: 1,
            baseUrl: obtenerUrlBase(req)
        });

        res.json({
            mensaje: `¡${nombreMayus} registrado con éxito!`,
            datos_sms: infoSms.datos_cuenta,
            usuario: {
                id: result.insertId,
                nombre: nombreMayus,
                matricula: mat,
                telefono: telVal,
                email: telVal,
                rol: 'estudiante',
                carrera: carreraVal,
                semestre: semVal
            }
        });
    } catch (err) {
        res.status(400).json({ error: err.message || err.code || "Error de base de datos" });
    }
});

// Login general (Exclusivo para Alumnos y Administradores)
app.post('/api/login', async (req, res) => {
    try {
        const idf = (req.body.usuario || req.body.identificador || req.body.matricula || '').trim();
        const pass = (req.body.password || '').trim();

        if (!idf || !pass) {
            return res.status(400).json({ error: "Ingresa tu usuario/matrícula y contraseña." });
        }

        // 1. Buscar en tabla usuarios (por matrícula, nombre, teléfono o correo)
        const idfTel = normalizarTelefono(idf) || idf;
        const [rows] = await pool.query(
            'SELECT id, nombre, matricula, telefono, email, password, rol, carrera, semestre, nivel_asignado, profesor_id FROM usuarios WHERE (LOWER(TRIM(matricula)) = LOWER(?) OR LOWER(TRIM(nombre)) = LOWER(?) OR TRIM(telefono) = ? OR LOWER(TRIM(email)) = LOWER(?))',
            [idf, idf, idfTel, idf]
        );

        if (rows.length > 0 && rows[0].password === pass) {
            const u = rows[0];
            if (u.rol === 'profesor') {
                return res.status(403).json({
                    error: "Este inicio de sesión general es exclusivo para Alumnos y Administradores. Si eres Maestro / Juez Evaluador, ingresa mediante tu enlace exclusivo (/jueces).",
                    es_profesor: true
                });
            }
            delete u.password;
            return res.json({ mensaje: "Acceso correcto", usuario: u });
        }

        // 2.b Si no coincide, verificar si es admin en tabla legacy administradores (si existe)
        try {
            const [admins] = await pool.query('SELECT * FROM administradores WHERE usuario = ? AND password = ?', [idf, pass]);
            if (admins.length > 0) {
                return res.json({
                    mensaje: "Acceso concedido como Administrador",
                    usuario: {
                        id: admins[0].id || 1,
                        nombre: admins[0].nombre || 'ADMINISTRADOR GENERAL',
                        matricula: admins[0].usuario,
                        rol: 'admin',
                        carrera: 'General'
                    }
                });
            }
        } catch (e) {
            // Tabla legacy administradores no existe, continuar
        }

        // 3. Si es un profesor intentando entrar por el login general, indicarle que use el enlace exclusivo /jueces
        const [profes] = await pool.query(
            'SELECT id FROM profesores WHERE (LOWER(TRIM(nombre)) = LOWER(?) OR TRIM(telefono) = ? OR LOWER(TRIM(email)) = LOWER(?) OR id = ?) AND password = ?',
            [idf, idfTel, idf, isNaN(idf) ? -1 : parseInt(idf), pass]
        );

        if (profes.length > 0) {
            return res.status(403).json({
                error: "Este inicio de sesión general es exclusivo para Alumnos y Administradores. Si eres Maestro / Juez Evaluador, ingresa mediante tu enlace exclusivo (/jueces).",
                es_profesor: true
            });
        }

        return res.status(401).json({ error: "Matrícula/Usuario o contraseña incorrectos." });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Obtener carteles del alumno (para su dashboard personal)
app.get('/api/estudiantes/:id/carteles', async (req, res) => {
    try {
        const usuarioId = req.params.id;
        const [uRows] = await pool.query('SELECT id, nombre FROM usuarios WHERE id = ?', [usuarioId]);
        const nombreU = uRows.length > 0 ? uRows[0].nombre : '';

        const query = `
            SELECT 
                c.id, c.titulo_cartel, c.clave, c.nombre_equipo, c.participantes, c.carrera, c.semestre, c.nivel, c.archivo_url,
                c.profesor_asesor_id, c.profesores_asesores_ids, c.profesores_asesores_nombres,
                COUNT(e.id) as num_evaluaciones,
                ROUND(AVG(e.puntaje_total), 2) as promedio_final,
                ROUND(AVG(COALESCE(NULLIF(e.estrellas_ponderadas, 0), e.puntaje_total / 20.0)), 2) as promedio_estrellas,
                COALESCE(NULLIF(c.profesores_asesores_nombres, ''), (SELECT nombre FROM profesores p WHERE p.id = c.profesor_asesor_id)) as asesor_nombre
            FROM carteles c
            LEFT JOIN evaluaciones e ON c.id = e.cartel_id
            WHERE c.usuario_id = ? OR (c.participantes IS NOT NULL AND UPPER(c.participantes) LIKE ?)
            GROUP BY c.id
            ORDER BY c.id DESC
        `;
        const [rows] = await pool.query(query, [usuarioId, `%${nombreU}%`]);

        // Adjuntar comentarios/retroalimentación de los evaluadores para cada cartel del estudiante
        let mapaComentarios = {};
        if (rows.length > 0) {
            try {
                const ids = rows.map(r => r.id);
                const placeholders = ids.map(() => '?').join(',');
                const [evalComRows] = await pool.query(
                    `SELECT cartel_id, comentarios, created_at
                     FROM evaluaciones
                     WHERE cartel_id IN (${placeholders})
                       AND comentarios IS NOT NULL
                       AND TRIM(comentarios) <> ''
                     ORDER BY id ASC`,
                    ids
                );
                evalComRows.forEach(ev => {
                    if (!mapaComentarios[ev.cartel_id]) mapaComentarios[ev.cartel_id] = [];
                    mapaComentarios[ev.cartel_id].push({
                        numero: mapaComentarios[ev.cartel_id].length + 1,
                        texto: String(ev.comentarios || '').trim(),
                        fecha: ev.created_at || null
                    });
                });
            } catch (eCom) {}
        }

        const resultado = rows.map(r => ({
            ...r,
            comentarios_evaluadores: mapaComentarios[r.id] || []
        }));

        res.json(resultado);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Sincronización bidireccional segura entre las tablas `profesores` y `usuarios`
// (cubre cargas directas en BD a `profesores` y usuarios con rol 'profesor' sin profesor_id, evitando duplicados por concurrencia)
let promesaSyncProfesores = null;
async function sincronizarProfesoresYUsuarios() {
    if (!pool) return;
    if (promesaSyncProfesores) {
        return promesaSyncProfesores;
    }
    promesaSyncProfesores = (async () => {
        try {
            // 1. Usuarios con rol 'profesor' sin profesor_id -> vincular o crear en `profesores`
            const [usuariosProfeSinId] = await pool.query(
                "SELECT id, nombre, telefono, email, carrera, nivel_asignado, password FROM usuarios WHERE rol = 'profesor' AND profesor_id IS NULL"
            );
            for (const u of usuariosProfeSinId) {
                try {
                    const nombreU = convertirMayusculas(String(u.nombre || '').trim()) || `PROFESOR ${u.id}`;
                    const telU = (u.telefono && String(u.telefono).trim())
                        ? String(u.telefono).trim()
                        : ((u.email && String(u.email).trim()) ? String(u.email).trim() : null);
                    const emailU = (u.email && String(u.email).trim()) ? String(u.email).trim() : telU;
                    const carreraU = normalizarCarrerasMultiples(u.carrera, 'Ingeniería');
                    const nivelU = [1, 2, 3].includes(Number(u.nivel_asignado)) ? Number(u.nivel_asignado) : 1;
                    const passU = (u.password && String(u.password).trim()) ? String(u.password).trim() : '123456';

                    const [pExist] = await pool.query(`
                        SELECT p.id
                        FROM profesores p
                        LEFT JOIN usuarios u2 ON u2.profesor_id = p.id
                        WHERE u2.id IS NULL AND LOWER(TRIM(p.nombre)) = LOWER(TRIM(?))
                        LIMIT 1
                    `, [nombreU]);

                    let profIdVincular;
                    if (pExist.length > 0) {
                        profIdVincular = pExist[0].id;
                    } else {
                        const [pIns] = await pool.query(
                            'INSERT INTO profesores (nombre, telefono, email, carrera, nivel_asignado, password) VALUES (?, ?, ?, ?, ?, ?)',
                            [nombreU, telU, emailU, carreraU, nivelU, passU]
                        );
                        profIdVincular = pIns.insertId;
                    }
                    await pool.query('UPDATE usuarios SET profesor_id = ? WHERE id = ?', [profIdVincular, u.id]);
                } catch (errU) {
                    console.warn(`[Sync usuario->profesor] Omitido usuario id=${u.id}:`, errU.message || errU.code);
                }
            }

            // 2. Profesores en `profesores` que aún no tienen registro en `usuarios` -> crear en `usuarios`
            const [profesSinUsuario] = await pool.query(`
                SELECT p.*
                FROM profesores p
                LEFT JOIN usuarios u ON u.profesor_id = p.id
                WHERE u.id IS NULL
                ORDER BY p.id ASC
            `);
            for (const p of profesSinUsuario) {
                try {
                    const nombreP = convertirMayusculas(String(p.nombre || '').trim()) || `PROFESOR ${p.id}`;
                    const telVal = (p.telefono && String(p.telefono).trim())
                        ? String(p.telefono).trim()
                        : ((p.email && String(p.email).trim()) ? String(p.email).trim() : null);
                    const emailVal = (p.email && String(p.email).trim()) ? String(p.email).trim() : telVal;
                    const carreraP = normalizarCarrerasMultiples(p.carrera, 'Ingeniería');
                    const nivelP = [1, 2, 3].includes(Number(p.nivel_asignado)) ? Number(p.nivel_asignado) : 1;
                    const passP = (p.password && String(p.password).trim()) ? String(p.password).trim() : '123456';

                    if (!p.password || !String(p.password).trim()) {
                        await pool.query('UPDATE profesores SET password = ? WHERE id = ?', [passP, p.id]);
                    }

                    const mat = await generarMatriculaUnica(nombreP, 'profesor', `prof_${p.id}`);
                    await pool.query(
                        "INSERT INTO usuarios (nombre, matricula, telefono, email, password, rol, carrera, nivel_asignado, profesor_id) VALUES (?, ?, ?, ?, ?, 'profesor', ?, ?, ?)",
                        [nombreP, mat, telVal, emailVal, passP, carreraP, nivelP, p.id]
                    );
                } catch (errP) {
                    console.warn(`[Sync profesor->usuario] Omitido profesor id=${p.id}:`, errP.message || errP.code);
                }
            }
        } catch (errSync) {
            console.warn('[Sync profesores<->usuarios]:', errSync.message || errSync.code);
        } finally {
            promesaSyncProfesores = null;
        }
    })();

    return promesaSyncProfesores;
}

// Listar todos los usuarios para el Admin (Alumnos, Profesores y Admins) incluyendo carteles asignados a cada profesor
app.get('/api/admin/usuarios', async (req, res) => {
    try {
        // Sincronizar bidireccionalmente profesores <-> usuarios (incluye cargas directas en BD)
        await sincronizarProfesoresYUsuarios();

        await limpiarAsignacionesDeAreasIncompatibles();

        const [rows] = await pool.query(`
            SELECT id, nombre, matricula, COALESCE(NULLIF(telefono, ''), email) as telefono, email, CASE WHEN rol = 'profesor' THEN password ELSE NULL END as password, rol, carrera, semestre, nivel_asignado, profesor_id, created_at
            FROM usuarios
            ORDER BY 
                CASE rol WHEN 'admin' THEN 1 WHEN 'profesor' THEN 2 ELSE 3 END,
                nombre ASC
        `);

        const [asignacionesRows] = await pool.query(`
            SELECT 
                a.id as asignacion_id,
                a.cartel_id,
                a.profesor_id,
                c.titulo_cartel,
                c.clave,
                c.nombre_equipo,
                c.participantes,
                c.carrera as cartel_carrera,
                c.semestre as cartel_semestre,
                c.nivel as cartel_nivel,
                c.archivo_url,
                CASE WHEN e.id IS NOT NULL THEN 1 ELSE 0 END as ya_evaluo,
                e.puntaje_total,
                ROUND(COALESCE(NULLIF(e.estrellas_ponderadas, 0), e.puntaje_total / 20.0), 2) as estrellas_otorgadas
            FROM asignaciones a
            JOIN carteles c ON a.cartel_id = c.id
            LEFT JOIN evaluaciones e ON (e.cartel_id = a.cartel_id AND e.profesor_id = a.profesor_id)
            ORDER BY a.id ASC
        `);

        const mapaPorProfesor = {};
        asignacionesRows.forEach(a => {
            if (!mapaPorProfesor[a.profesor_id]) mapaPorProfesor[a.profesor_id] = [];
            mapaPorProfesor[a.profesor_id].push(a);
        });

        const resultado = rows.map(u => ({
            ...u,
            telefono: u.telefono || '',
            carteles_asignados: u.profesor_id ? (mapaPorProfesor[u.profesor_id] || []) : []
        }));

        res.json(resultado);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Función auxiliar para generar un identificador de usuario único para profesores/usuarios
async function generarMatriculaUnica(nombre, rol = 'profesor', matriculaBase = '') {
    const limpio = (nombre || '')
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9\s]/g, '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);

    const prefijo = rol === 'profesor' ? 'prof_' : (rol === 'admin' ? 'admin_' : 'uvm_');
    let base = (matriculaBase || '').trim().toLowerCase().replace(/\s+/g, '_');

    if (!base || (rol !== 'admin' && base === 'admin')) {
        if (limpio.length >= 2) {
            base = `${prefijo}${limpio[0]}_${limpio[1]}`;
        } else if (limpio.length === 1) {
            base = `${prefijo}${limpio[0]}`;
        } else {
            base = `${prefijo}${Math.floor(100 + Math.random() * 900)}`;
        }
    }

    let candidato = base;
    for (let intento = 0; intento < 15; intento++) {
        const [rows] = await pool.query('SELECT id FROM usuarios WHERE LOWER(TRIM(matricula)) = LOWER(?)', [candidato]);
        if (rows.length === 0) {
            return candidato;
        }
        candidato = `${base}_${Math.floor(100 + Math.random() * 900)}`;
    }
    return `${base}_${Date.now().toString().slice(-4)}`;
}

// Admin da de alta a un usuario manualmente (eligiendo si es estudiante o profesor) y genera su SMS directo al instante
app.post('/api/admin/usuarios', async (req, res) => {
    try {
        const { nombre, matricula, telefono, celular, email, password, rol, carrera, carreras, semestre, nivel_asignado } = req.body;
        if (!nombre || !password) {
            return res.status(400).json({ error: "Nombre y contraseña son obligatorios." });
        }

        const nombreMayus = convertirMayusculas(nombre);
        const telVal = normalizarTelefono(telefono || celular || email || '') || null;
        const rolVal = (rol === 'profesor' || rol === 'admin') ? rol : 'estudiante';
        const rawCarrera = carreras !== undefined ? carreras : carrera;
        const carreraVal = rolVal === 'profesor'
            ? normalizarCarrerasMultiples(rawCarrera, 'Ingeniería')
            : ((typeof rawCarrera === 'string' && rawCarrera.trim()) ? normalizarCarreraIndividual(rawCarrera) : 'Ingeniería');
        const semVal = parseInt(semestre) || 1;
        const nivelVal = parseInt(nivel_asignado) || 1;

        let mat = (matricula || '').trim();
        // Si el navegador autocompletó "admin" por error al crear un profesor/estudiante o viene vacío, generamos uno limpio
        if (!mat || (rolVal !== 'admin' && mat.toLowerCase() === 'admin')) {
            mat = await generarMatriculaUnica(nombreMayus, rolVal, '');
        }

        // Buscar si ya existe por matrícula, o si es profesor y ya existe con el mismo nombre o teléfono
        let [existente] = await pool.query('SELECT * FROM usuarios WHERE LOWER(TRIM(matricula)) = LOWER(?)', [mat]);

        if (existente.length === 0 && rolVal === 'profesor' && telVal) {
            const [porTel] = await pool.query(
                'SELECT * FROM usuarios WHERE (TRIM(telefono) = ? OR TRIM(email) = ?) AND LOWER(TRIM(nombre)) = LOWER(?)',
                [telVal, telVal, nombreMayus]
            );
            if (porTel.length > 0) existente = porTel;
        }

        if (existente.length > 0) {
            const uPrevio = existente[0];
            const mismoNombre = (uPrevio.nombre || '').trim().toUpperCase() === nombreMayus;
            const prevTel = normalizarTelefono(uPrevio.telefono || uPrevio.email || '');
            const mismoTel = Boolean(telVal && prevTel === telVal);

            // Verificar si era un registro huérfano (se eliminó de profesores pero quedó en usuarios)
            let esHuerfano = false;
            if (uPrevio.profesor_id) {
                const [pCheck] = await pool.query('SELECT id FROM profesores WHERE id = ?', [uPrevio.profesor_id]);
                if (pCheck.length === 0) esHuerfano = true;
            }

            if (mismoNombre || mismoTel || esHuerfano) {
                let profId = uPrevio.profesor_id;
                if (rolVal === 'profesor') {
                    if (profId && !esHuerfano) {
                        await pool.query(
                            'UPDATE profesores SET nombre = ?, telefono = ?, email = ?, carrera = ?, nivel_asignado = ?, password = ? WHERE id = ?',
                            [nombreMayus, telVal, telVal, carreraVal, nivelVal, password, profId]
                        );
                    } else {
                        const [pIns] = await pool.query(
                            'INSERT INTO profesores (nombre, telefono, email, carrera, nivel_asignado, password) VALUES (?, ?, ?, ?, ?, ?)',
                            [nombreMayus, telVal, telVal, carreraVal, nivelVal, password]
                        );
                        profId = pIns.insertId;
                    }
                }

                const matFinal = (rolVal !== 'admin' && (uPrevio.matricula || '').trim().toLowerCase() === 'admin')
                    ? await generarMatriculaUnica(nombreMayus, rolVal, '')
                    : uPrevio.matricula;

                await pool.query(
                    'UPDATE usuarios SET nombre = ?, matricula = ?, telefono = ?, email = ?, password = ?, rol = ?, carrera = ?, semestre = ?, nivel_asignado = ?, profesor_id = ? WHERE id = ?',
                    [nombreMayus, matFinal, telVal, telVal, password, rolVal, carreraVal, semVal, nivelVal, profId, uPrevio.id]
                );

                const infoSms = generarDatosSmsCuenta({
                    telefono: telVal,
                    nombre: nombreMayus,
                    matricula: matFinal,
                    password,
                    rol: rolVal,
                    carrera: carreraVal,
                    nivel_asignado: nivelVal,
                    baseUrl: obtenerUrlBase(req)
                });

                return res.json({
                    mensaje: `Usuario ${nombreMayus} registrado/actualizado como ${rolVal} exitosamente con usuario "${matFinal}".`,
                    listo_sms: infoSms.listo_sms,
                    enlace_acceso: infoSms.enlace_acceso,
                    datos_cuenta: infoSms.datos_cuenta,
                    usuario: { id: uPrevio.id, nombre: nombreMayus, matricula: matFinal, telefono: telVal, email: telVal, rol: rolVal, carrera: carreraVal, nivel_asignado: nivelVal, profesor_id: profId }
                });
            }

            // Si es un profesor o administrador NUEVO (persona distinta) y sólo coincidió el identificador de usuario, generamos uno único automáticamente
            if (rolVal === 'profesor' || rolVal === 'admin') {
                mat = await generarMatriculaUnica(nombreMayus, rolVal, mat);
            } else {
                return res.status(400).json({ error: `La matrícula "${mat}" ya está registrada por otro estudiante (${uPrevio.nombre}).` });
            }
        }

        let profId = null;
        if (rolVal === 'profesor') {
            const [pIns] = await pool.query(
                'INSERT INTO profesores (nombre, telefono, email, carrera, nivel_asignado, password) VALUES (?, ?, ?, ?, ?, ?)',
                [nombreMayus, telVal, telVal, carreraVal, nivelVal, password]
            );
            profId = pIns.insertId;
        }

        const [uIns] = await pool.query(
            'INSERT INTO usuarios (nombre, matricula, telefono, email, password, rol, carrera, semestre, nivel_asignado, profesor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [nombreMayus, mat, telVal, telVal, password, rolVal, carreraVal, semVal, nivelVal, profId]
        );

        const infoSms = generarDatosSmsCuenta({
            telefono: telVal,
            nombre: nombreMayus,
            matricula: mat,
            password,
            rol: rolVal,
            carrera: carreraVal,
            nivel_asignado: nivelVal,
            baseUrl: obtenerUrlBase(req)
        });

        res.json({
            mensaje: `Usuario ${nombreMayus} registrado como ${rolVal} exitosamente con usuario "${mat}".`,
            listo_sms: infoSms.listo_sms,
            enlace_acceso: infoSms.enlace_acceso,
            datos_cuenta: infoSms.datos_cuenta,
            usuario: { id: uIns.insertId, nombre: nombreMayus, matricula: mat, telefono: telVal, email: telVal, rol: rolVal, carrera: carreraVal, nivel_asignado: nivelVal, profesor_id: profId }
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Admin genera / envía por SMS directo el usuario, contraseña y enlace directo al dashboard de un profesor o usuario
async function manejarEnvioSmsUsuario(req, res) {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM usuarios WHERE id = ?', [id]);
        if (rows.length === 0) {
            return res.status(404).json({ error: "Usuario no encontrado." });
        }
        const u = rows[0];
        const rawInput = (req.body && (req.body.telefono || req.body.celular || req.body.email))
            ? (req.body.telefono || req.body.celular || req.body.email)
            : (u.telefono || u.email || '');
        const telDestino = normalizarTelefono(rawInput);

        if (!telDestino) {
            return res.status(400).json({ error: "Este usuario aún no tiene un número de celular registrado. Ingresa su número para enviarle el SMS directo." });
        }

        if (telDestino !== u.telefono) {
            await pool.query('UPDATE usuarios SET telefono = ?, email = ? WHERE id = ?', [telDestino, telDestino, u.id]);
            if (u.profesor_id) {
                await pool.query('UPDATE profesores SET telefono = ?, email = ? WHERE id = ?', [telDestino, telDestino, u.profesor_id]);
            }
        }

        const infoSms = generarDatosSmsCuenta({
            telefono: telDestino,
            nombre: u.nombre,
            matricula: u.matricula,
            password: u.password,
            rol: u.rol,
            carrera: u.carrera,
            nivel_asignado: u.nivel_asignado,
            baseUrl: obtenerUrlBase(req)
        });

        res.json({
            mensaje: `Mensaje de WhatsApp listo para enviar al número ${telDestino} con el usuario (${u.matricula}), contraseña y enlace directo.`,
            listo_sms: true,
            enlace_acceso: infoSms.enlace_acceso,
            sms_url: infoSms.sms_url,
            whatsapp_url: infoSms.whatsapp_url,
            datos_cuenta: infoSms.datos_cuenta
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
}

app.post('/api/admin/usuarios/:id/enviar-sms', manejarEnvioSmsUsuario);
app.post('/api/admin/usuarios/:id/reenviar-correo', manejarEnvioSmsUsuario);

// Admin cambia el rol de un usuario (Promover a Profesor / Asignar como Estudiante / Promover a Administrador)
app.put('/api/admin/usuarios/:id/rol', async (req, res) => {
    try {
        const { id } = req.params;
        const { rol, carrera, carreras, nivel_asignado, password, telefono, celular, email } = req.body;

        const [userRows] = await pool.query('SELECT * FROM usuarios WHERE id = ?', [id]);
        if (userRows.length === 0) return res.status(404).json({ error: "Usuario no encontrado." });
        const user = userRows[0];

        const rolesValidos = ['estudiante', 'profesor', 'admin'];
        const nuevoRol = rolesValidos.includes(rol) ? rol : 'estudiante';
        const rawCarrera = carreras !== undefined ? carreras : carrera;
        const nuevaCarrera = nuevoRol === 'profesor'
            ? normalizarCarrerasMultiples(rawCarrera || user.carrera, 'Ingeniería')
            : ((typeof rawCarrera === 'string' && rawCarrera.trim()) ? normalizarCarreraIndividual(rawCarrera) : (nuevoRol === 'admin' ? 'General' : (user.carrera || 'Ingeniería')));
        const nuevoNivel = parseInt(nivel_asignado) || user.nivel_asignado || 1;
        const passActualizada = (password && password.trim()) ? password.trim() : user.password;
        const rawTel = telefono !== undefined ? telefono : (celular !== undefined ? celular : email);
        const telActualizado = rawTel !== undefined ? (normalizarTelefono(rawTel) || null) : (user.telefono || user.email || null);

        // Protección: Evitar degradar al único administrador del sistema
        if (user.rol === 'admin' && nuevoRol !== 'admin') {
            const [[{ totalAdmins }]] = await pool.query("SELECT COUNT(*) as totalAdmins FROM usuarios WHERE rol = 'admin'");
            if (totalAdmins <= 1) {
                return res.status(400).json({ error: "No es posible quitar el rol de Administrador porque es el único administrador registrado en el sistema." });
            }
        }

        let profId = user.profesor_id;

        if (nuevoRol === 'profesor') {
            if (!profId) {
                const [pIns] = await pool.query(
                    'INSERT INTO profesores (nombre, telefono, email, carrera, nivel_asignado, password) VALUES (?, ?, ?, ?, ?, ?)',
                    [user.nombre, telActualizado, telActualizado, nuevaCarrera, nuevoNivel, passActualizada || '123456']
                );
                profId = pIns.insertId;
            } else {
                await pool.query(
                    'UPDATE profesores SET telefono = ?, email = ?, carrera = ?, nivel_asignado = ?, password = ? WHERE id = ?',
                    [telActualizado, telActualizado, nuevaCarrera, nuevoNivel, passActualizada, profId]
                );
            }
        } else if (profId && passActualizada !== user.password) {
            await pool.query('UPDATE profesores SET password = ? WHERE id = ?', [passActualizada, profId]);
        }

        await pool.query(
            'UPDATE usuarios SET rol = ?, telefono = ?, email = ?, carrera = ?, nivel_asignado = ?, profesor_id = ?, password = ? WHERE id = ?',
            [nuevoRol, telActualizado, telActualizado, nuevaCarrera, nuevoNivel, profId, passActualizada, id]
        );

        await limpiarAsignacionesDeAreasIncompatibles();

        const infoSms = generarDatosSmsCuenta({
            telefono: telActualizado,
            nombre: user.nombre,
            matricula: user.matricula,
            password: passActualizada,
            rol: nuevoRol,
            carrera: nuevaCarrera,
            nivel_asignado: nuevoNivel,
            baseUrl: obtenerUrlBase(req)
        });

        const rolTexto = nuevoRol === 'admin' ? 'ADMINISTRADOR' : (nuevoRol === 'profesor' ? 'PROFESOR JUEZ' : 'ESTUDIANTE');

        res.json({
            mensaje: `¡Usuario ${user.nombre} ahora tiene el rol de ${rolTexto}!`,
            listo_sms: infoSms.listo_sms,
            enlace_acceso: infoSms.enlace_acceso,
            datos_cuenta: infoSms.datos_cuenta,
            usuario: { ...user, telefono: telActualizado, email: telActualizado, rol: nuevoRol, carrera: nuevaCarrera, nivel_asignado: nuevoNivel, profesor_id: profId }
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Admin edita datos de un usuario
app.put('/api/admin/usuarios/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { nombre, matricula, telefono, celular, email, carrera, carreras, semestre, nivel_asignado, password, rol } = req.body;

        const [userRows] = await pool.query('SELECT * FROM usuarios WHERE id = ?', [id]);
        if (userRows.length === 0) return res.status(404).json({ error: "Usuario no encontrado." });
        const user = userRows[0];

        const rolesValidos = ['estudiante', 'profesor', 'admin'];
        const rolFinal = (rol && rolesValidos.includes(rol)) ? rol : user.rol;

        if (user.rol === 'admin' && rolFinal !== 'admin') {
            const [[{ totalAdmins }]] = await pool.query("SELECT COUNT(*) as totalAdmins FROM usuarios WHERE rol = 'admin'");
            if (totalAdmins <= 1) {
                return res.status(400).json({ error: "No es posible remover el rol de Administrador al único administrador registrado." });
            }
        }

        const nombreMayus = nombre ? convertirMayusculas(nombre) : user.nombre;
        const mat = matricula ? matricula.trim() : user.matricula;
        const rawTel = telefono !== undefined ? telefono : (celular !== undefined ? celular : email);
        const telVal = rawTel !== undefined ? (normalizarTelefono(rawTel) || null) : (user.telefono || user.email || null);
        const rawCarrera = carreras !== undefined ? carreras : carrera;
        const car = rolFinal === 'profesor'
            ? normalizarCarrerasMultiples(rawCarrera || user.carrera, 'Ingeniería')
            : normalizarCarreraIndividual(rawCarrera || user.carrera);
        const sem = semestre !== undefined ? parseInt(semestre) : user.semestre;
        const niv = nivel_asignado !== undefined ? parseInt(nivel_asignado) : user.nivel_asignado;
        const pass = (password && password.trim()) ? password.trim() : user.password;

        await pool.query(
            'UPDATE usuarios SET nombre = ?, matricula = ?, telefono = ?, email = ?, carrera = ?, semestre = ?, nivel_asignado = ?, password = ?, rol = ? WHERE id = ?',
            [nombreMayus, mat, telVal, telVal, car, sem, niv, pass, rolFinal, id]
        );

        if (user.profesor_id) {
            await pool.query(
                'UPDATE profesores SET nombre = ?, telefono = ?, email = ?, carrera = ?, nivel_asignado = ?, password = ? WHERE id = ?',
                [nombreMayus, telVal, telVal, car, niv, pass, user.profesor_id]
            );
            await limpiarAsignacionesDeAreasIncompatibles();
        }

        res.json({ mensaje: "Usuario actualizado correctamente" });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Admin elimina un usuario
app.delete('/api/admin/usuarios/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const [u] = await pool.query('SELECT * FROM usuarios WHERE id = ?', [id]);
        if (u.length === 0) return res.status(404).json({ error: "Usuario no encontrado" });

        // Protección: No permitir eliminar al único administrador
        if (u[0].rol === 'admin') {
            const [[{ totalAdmins }]] = await pool.query("SELECT COUNT(*) as totalAdmins FROM usuarios WHERE rol = 'admin'");
            if (totalAdmins <= 1) {
                return res.status(400).json({ error: "No es posible eliminar al único Administrador del sistema." });
            }
        }

        // Si tiene profesor_id, limpiar sus relaciones y eliminar de profesores también
        if (u[0].profesor_id) {
            await pool.query('DELETE FROM asignaciones WHERE profesor_id = ?', [u[0].profesor_id]);
            await pool.query('DELETE FROM evaluaciones WHERE profesor_id = ?', [u[0].profesor_id]);
            await pool.query('UPDATE carteles SET profesor_asesor_id = NULL WHERE profesor_asesor_id = ?', [u[0].profesor_id]);
            await pool.query('DELETE FROM profesores WHERE id = ?', [u[0].profesor_id]);
        }

        await pool.query('DELETE FROM usuarios WHERE id = ?', [id]);
        res.json({ mensaje: "Usuario eliminado exitosamente" });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// --- ENDPOINTS ADMINISTRADOR (AUTENTICACIÓN Y METRICAS) ---

app.post('/api/admin/login', async (req, res) => {
    try {
        const idf = (req.body.usuario || '').trim();
        const pass = (req.body.password || '').trim();

        if (!idf || !pass) {
            return res.status(400).json({ error: "Por favor ingresa usuario y contraseña de administrador." });
        }

        // 1. Buscar en la tabla principal usuarios con rol 'admin'
        const [rows] = await pool.query(
            'SELECT id, nombre, matricula, rol, carrera, semestre, nivel_asignado FROM usuarios WHERE (LOWER(TRIM(matricula)) = LOWER(?) OR LOWER(TRIM(nombre)) = LOWER(?)) AND password = ? AND rol = "admin"',
            [idf, idf, pass]
        );

        if (rows.length > 0) {
            return res.json({ mensaje: "Acceso concedido", usuario: rows[0] });
        }

        // 2. Soporte fallback para tabla legacy administradores (si existe)
        try {
            const [admins] = await pool.query('SELECT * FROM administradores WHERE usuario = ? AND password = ?', [idf, pass]);
            if (admins.length > 0) {
                return res.json({
                    mensaje: "Acceso concedido",
                    usuario: {
                        id: admins[0].id || 1,
                        nombre: admins[0].nombre || 'ADMINISTRADOR GENERAL',
                        matricula: admins[0].usuario,
                        rol: 'admin',
                        carrera: 'General'
                    }
                });
            }
        } catch (e) {
            // Tabla legacy no existe o no tiene datos
        }

        return res.status(401).json({ error: "Credenciales incorrectas o este usuario no cuenta con privilegios de Administrador." });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Cambiar el nivel de evaluación de un profesor
app.put('/api/profesores/:id/nivel', async (req, res) => {
    try {
        const { id } = req.params;
        const { nivel_asignado } = req.body;
        await pool.query('UPDATE profesores SET nivel_asignado = ? WHERE id = ?', [parseInt(nivel_asignado), id]);
        res.json({ mensaje: "Nivel de profesor actualizado correctamente" });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Cambiar el área / carrera de un profesor (soporta una o múltiples áreas sin límite para profesores multidisciplinarios)
app.put('/api/profesores/:id/carrera', async (req, res) => {
    try {
        const { id } = req.params;
        const { carrera, carreras, usuario_id } = req.body;
        const rawCarrera = carreras !== undefined ? carreras : carrera;
        const carreraNormalizada = normalizarCarrerasMultiples(rawCarrera, 'Ingeniería');

        let profId = parseInt(id);
        let userId = usuario_id ? parseInt(usuario_id) : null;

        // Verificar si id corresponde a profesores.id; si no existe y existe en usuarios, sincronizar
        const [pCheck] = await pool.query('SELECT id FROM profesores WHERE id = ?', [profId]);
        if (pCheck.length === 0 && (userId || profId)) {
            const [uRows] = await pool.query('SELECT id, profesor_id FROM usuarios WHERE id = ?', [userId || profId]);
            if (uRows.length > 0 && uRows[0].profesor_id) {
                profId = uRows[0].profesor_id;
                userId = uRows[0].id;
            }
        }

        if (profId) {
            await pool.query('UPDATE profesores SET carrera = ? WHERE id = ?', [carreraNormalizada, profId]);
            await pool.query('UPDATE usuarios SET carrera = ? WHERE profesor_id = ?', [carreraNormalizada, profId]);
        }
        if (userId) {
            await pool.query('UPDATE usuarios SET carrera = ? WHERE id = ?', [carreraNormalizada, userId]);
        }

        await limpiarAsignacionesDeAreasIncompatibles();
        res.json({
            mensaje: "Área(s) del profesor actualizadas correctamente",
            carrera: carreraNormalizada,
            areas_generales: obtenerAreasGenerales(carreraNormalizada)
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Eliminar a todos los profesores y limpiar sus relaciones (para preparar una nueva carga de jueces)
app.delete('/api/admin/profesores/todos', async (req, res) => {
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();

        const [profes] = await connection.execute('SELECT id FROM profesores');
        const [usuariosProfe] = await connection.execute("SELECT id FROM usuarios WHERE rol = 'profesor'");
        const totalEliminados = Math.max(profes.length, usuariosProfe.length);

        await connection.execute('DELETE FROM asignaciones');
        await connection.execute('DELETE FROM evaluaciones');
        await connection.execute('UPDATE carteles SET profesor_asesor_id = NULL, profesores_asesores_ids = NULL');
        await connection.execute("DELETE FROM usuarios WHERE rol = 'profesor'");
        await connection.execute('UPDATE usuarios SET profesor_id = NULL WHERE profesor_id IS NOT NULL');
        await connection.execute('DELETE FROM profesores');

        await connection.commit();
        res.json({
            mensaje: totalEliminados > 0
                ? `Se eliminaron ${totalEliminados} profesor(es) y se limpiaron sus asignaciones y evaluaciones.`
                : 'No había profesores registrados para eliminar.',
            eliminados: totalEliminados
        });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (e) {}
        }
        res.status(400).json({ error: err.message });
    } finally {
        if (connection) connection.release();
    }
});

// Eliminar a un profesor y limpiar sus relaciones
app.delete('/api/profesores/:id', async (req, res) => {
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const { id } = req.params;

        await connection.execute('DELETE FROM asignaciones WHERE profesor_id = ?', [id]);
        await connection.execute('DELETE FROM evaluaciones WHERE profesor_id = ?', [id]);
        await connection.execute('UPDATE carteles SET profesor_asesor_id = NULL WHERE profesor_asesor_id = ?', [id]);
        await connection.execute('DELETE FROM usuarios WHERE profesor_id = ?', [id]);
        await connection.execute('DELETE FROM profesores WHERE id = ?', [id]);

        await connection.commit();
        res.json({ mensaje: "Profesor eliminado exitosamente" });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (e) {}
        }
        res.status(400).json({ error: err.message });
    } finally {
        if (connection) connection.release();
    }
});

// Métricas para el Dashboard
app.get('/api/admin/metricas', async (req, res) => {
    try {
        const [[carteles]] = await pool.query('SELECT COUNT(*) as total FROM carteles');
        const [[profesores]] = await pool.query('SELECT COUNT(*) as total FROM profesores');
        const [[evaluaciones]] = await pool.query('SELECT COUNT(*) as total FROM evaluaciones');
        const [[estudiantes]] = await pool.query("SELECT COUNT(*) as total FROM usuarios WHERE rol = 'estudiante'");
        const [[administradores]] = await pool.query("SELECT COUNT(*) as total FROM usuarios WHERE rol = 'admin'");
        const estadoCalif = await obtenerEstadoCalificaciones(true);
        res.json({
            carteles: carteles.total,
            profesores: profesores.total,
            estudiantes: estudiantes.total,
            administradores: administradores.total,
            evaluaciones: evaluaciones.total,
            calificaciones_abiertas: estadoCalif.abiertas,
            cerrado_en: estadoCalif.cerrado_en
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Estado de calificaciones del evento (abiertas o cerradas)
app.get('/api/estado-calificaciones', async (req, res) => {
    try {
        const estado = await obtenerEstadoCalificaciones(true);
        res.json({
            calificaciones_abiertas: estado.abiertas,
            cerrado_en: estado.cerrado_en,
            updated_at: estado.updated_at
        });
    } catch (err) {
        res.status(400).json({ error: (err && (err.message || err.code)) || 'Error al consultar el estado de calificaciones.' });
    }
});

// Cerrar o abrir calificaciones desde el Panel de Administración
app.post('/api/admin/estado-calificaciones', async (req, res) => {
    try {
        const body = req.body || {};
        const rawValor = body.abiertas !== undefined ? body.abiertas : body.calificaciones_abiertas;
        if (typeof rawValor !== 'boolean') {
            return res.status(400).json({ error: 'Debes indicar si las calificaciones estarán abiertas (true) o cerradas (false).' });
        }

        const estado = await actualizarEstadoCalificaciones(rawValor);
        res.json({
            mensaje: estado.abiertas
                ? 'Las calificaciones han sido ABIERTAS. Los jueces ya pueden registrar evaluaciones.'
                : 'Las calificaciones han sido CERRADAS. El sistema ya no recibirá más evaluaciones.',
            calificaciones_abiertas: estado.abiertas,
            cerrado_en: estado.cerrado_en
        });
    } catch (err) {
        res.status(400).json({ error: (err && (err.message || err.code)) || 'Error al actualizar el estado de calificaciones.' });
    }
});

// --- ENDPOINTS PROFESORES Y JUECES ---

app.get('/api/profesores', async (req, res) => {
    try {
        await sincronizarProfesoresYUsuarios();

        const [rows] = await pool.query('SELECT id, nombre, carrera, nivel_asignado FROM profesores ORDER BY nombre ASC');
        res.json(rows);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.post('/api/profesores', async (req, res) => {
    try {
        const { nombre, matricula, telefono, celular, email, carrera, carreras, nivel_asignado, password } = req.body;
        if (!nombre || !password) {
            return res.status(400).json({ error: "El nombre y la contraseña son obligatorios" });
        }
        const nombreMayus = convertirMayusculas(nombre.trim());
        const telVal = normalizarTelefono(telefono || celular || email || '') || null;
        const rawCarrera = carreras !== undefined ? carreras : carrera;
        const areaCarrera = normalizarCarrerasMultiples(rawCarrera, 'Ingeniería');
        const nivelAleatorio = Math.floor(Math.random() * 3) + 1;
        const nivel = (nivel_asignado !== undefined && nivel_asignado !== null && nivel_asignado !== '') 
            ? parseInt(nivel_asignado) 
            : nivelAleatorio;

        const query = 'INSERT INTO profesores (nombre, telefono, email, carrera, nivel_asignado, password) VALUES (?, ?, ?, ?, ?, ?)';
        const [result] = await pool.query(query, [nombreMayus, telVal, telVal, areaCarrera, nivel, password]);
        const profId = result.insertId;

        const matFinal = (matricula && matricula.trim()) ? matricula.trim() : `prof_${profId}`;
        const [uIns] = await pool.query(
            "INSERT INTO usuarios (nombre, matricula, telefono, email, password, rol, carrera, nivel_asignado, profesor_id) VALUES (?, ?, ?, ?, ?, 'profesor', ?, ?, ?)",
            [nombreMayus, matFinal, telVal, telVal, password, areaCarrera, nivel, profId]
        );

        const infoSms = generarDatosSmsCuenta({
            telefono: telVal,
            nombre: nombreMayus,
            matricula: matFinal,
            password,
            rol: 'profesor',
            carrera: areaCarrera,
            nivel_asignado: nivel,
            baseUrl: obtenerUrlBase(req)
        });

        res.json({
            id: profId,
            usuario_id: uIns.insertId,
            matricula: matFinal,
            listo_sms: infoSms.listo_sms,
            enlace_acceso: infoSms.enlace_acceso,
            datos_cuenta: infoSms.datos_cuenta,
            mensaje: `Profesor ${nombreMayus} registrado con éxito en ${areaCarrera}.`
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Asignar niveles aleatorios y balanceados a todos los profesores
app.post('/api/admin/profesores/randomizar-niveles', async (req, res) => {
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [profesores] = await connection.execute('SELECT id, carrera FROM profesores');
        
        if (profesores.length === 0) {
            await connection.rollback();
            return res.status(400).json({ error: "No hay profesores registrados para asignar niveles." });
        }

        const porArea = {};
        profesores.forEach(p => {
            const area = obtenerAreaGeneral(p.carrera) || 'General';
            if (!porArea[area]) porArea[area] = [];
            porArea[area].push(p.id);
        });

        for (const area in porArea) {
            const ids = porArea[area];
            for (let i = ids.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [ids[i], ids[j]] = [ids[j], ids[i]];
            }
            for (let i = 0; i < ids.length; i++) {
                const nuevoNivel = (i % 3) + 1;
                await connection.execute('UPDATE profesores SET nivel_asignado = ? WHERE id = ?', [nuevoNivel, ids[i]]);
                await connection.execute('UPDATE usuarios SET nivel_asignado = ? WHERE profesor_id = ?', [nuevoNivel, ids[i]]);
            }
        }

        await connection.commit();
        res.json({ mensaje: `¡Se asignaron y balancearon aleatoriamente los niveles para ${profesores.length} profesor(es) por área!` });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (e) {}
        }
        res.status(400).json({ error: err.message });
    } finally {
        if (connection) connection.release();
    }
});

// Login exclusivo para Maestros y Jueces Evaluadores (mediante enlace /jueces)
app.post('/api/login/profesor', async (req, res) => {
    try {
        const idf = (req.body.usuario || req.body.identificador || req.body.matricula || req.body.nombre || req.body.profesor_id || '').toString().trim();
        const pass = (req.body.password || '').toString().trim();

        if (!idf || !pass) {
            return res.status(400).json({ error: "Por favor ingresa tu usuario/celular y contraseña de profesor." });
        }

        const idfTel = normalizarTelefono(idf) || idf;

        // 1. Buscar en tabla usuarios (por matrícula, teléfono, correo o nombre)
        const [uRows] = await pool.query(
            'SELECT id, nombre, matricula, telefono, email, password, rol, carrera, semestre, nivel_asignado, profesor_id FROM usuarios WHERE (LOWER(TRIM(matricula)) = LOWER(?) OR TRIM(telefono) = ? OR LOWER(TRIM(email)) = LOWER(?) OR LOWER(TRIM(nombre)) = LOWER(?))',
            [idf, idfTel, idf, idf]
        );

        if (uRows.length > 0 && uRows[0].password === pass) {
            const u = uRows[0];
            if (u.rol !== 'profesor') {
                return res.status(403).json({
                    error: "Este acceso es exclusivo para Maestros y Jueces Evaluadores. Si eres Alumno o Administrador, ingresa desde el acceso general."
                });
            }

            if (!u.profesor_id) {
                const telU = u.telefono || u.email || null;
                const [pIns] = await pool.query(
                    'INSERT INTO profesores (nombre, telefono, email, carrera, nivel_asignado, password) VALUES (?, ?, ?, ?, ?, ?)',
                    [u.nombre, telU, telU, u.carrera || 'Ingeniería', u.nivel_asignado || 1, u.password || '123456']
                );
                u.profesor_id = pIns.insertId;
                await pool.query('UPDATE usuarios SET profesor_id = ? WHERE id = ?', [u.profesor_id, u.id]);
            }

            delete u.password;
            return res.json({
                mensaje: "Acceso concedido como Profesor Juez",
                usuario: u,
                ...u
            });
        }

        // 2. Buscar en tabla profesores directamente (por nombre, teléfono, correo o ID)
        const idParam = isNaN(idf) ? -1 : parseInt(idf);
        const [profes] = await pool.query(
            'SELECT id, nombre, telefono, email, carrera, nivel_asignado, password FROM profesores WHERE (LOWER(TRIM(nombre)) = LOWER(?) OR TRIM(telefono) = ? OR LOWER(TRIM(email)) = LOWER(?) OR id = ?) AND password = ?',
            [idf, idfTel, idf, idParam, pass]
        );

        if (profes.length > 0) {
            const p = profes[0];
            const telP = p.telefono || p.email || null;
            const [uCheck] = await pool.query('SELECT id, matricula, telefono, email, rol FROM usuarios WHERE profesor_id = ?', [p.id]);
            let uId = uCheck.length > 0 ? uCheck[0].id : null;
            let mat = uCheck.length > 0 ? uCheck[0].matricula : `prof_${p.id}`;
            if (!uId) {
                const [ins] = await pool.query(
                    "INSERT INTO usuarios (nombre, matricula, telefono, email, password, rol, carrera, nivel_asignado, profesor_id) VALUES (?, ?, ?, ?, ?, 'profesor', ?, ?, ?)",
                    [p.nombre.toUpperCase(), mat, telP, telP, pass, p.carrera, p.nivel_asignado, p.id]
                );
                uId = ins.insertId;
            }
            const usuarioObj = {
                id: uId,
                nombre: p.nombre.toUpperCase(),
                matricula: mat,
                telefono: telP,
                email: telP,
                rol: 'profesor',
                carrera: p.carrera,
                nivel_asignado: p.nivel_asignado,
                profesor_id: p.id
            };
            return res.json({
                mensaje: "Acceso concedido como Profesor Juez",
                usuario: usuarioObj,
                ...usuarioObj
            });
        }

        return res.status(401).json({ error: "Usuario/Celular o contraseña de profesor incorrectos." });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// --- CARTELES, CLAVES Y EVALUACIONES ---

// Obtener lista completa de carteles para administración (incluyendo profesores asignados y asesores múltiples)
app.get('/api/admin/carteles', async (req, res) => {
    try {
        await limpiarAsignacionesDeAreasIncompatibles();
        const query = `
            SELECT 
                c.id, c.titulo_cartel, c.clave, c.nombre_equipo, c.participantes, c.carrera, c.semestre, c.nivel, c.archivo_url,
                c.profesor_asesor_id, c.profesores_asesores_ids, c.profesores_asesores_nombres,
                COUNT(e.id) as num_evaluaciones,
                ROUND(AVG(e.puntaje_total), 2) as promedio_final,
                ROUND(AVG(COALESCE(NULLIF(e.estrellas_ponderadas, 0), e.puntaje_total / 20.0)), 2) as promedio_estrellas,
                COALESCE(NULLIF(c.profesores_asesores_nombres, ''), (SELECT nombre FROM profesores p WHERE p.id = c.profesor_asesor_id)) as asesor_nombre
            FROM carteles c
            LEFT JOIN evaluaciones e ON c.id = e.cartel_id
            GROUP BY c.id
            ORDER BY c.id DESC
        `;
        const [rows] = await pool.query(query);

        const [asignacionesRows] = await pool.query(`
            SELECT 
                a.id as asignacion_id,
                a.cartel_id,
                a.profesor_id,
                p.nombre as profesor_nombre,
                p.carrera as profesor_carrera,
                p.nivel_asignado as profesor_nivel,
                CASE WHEN e.id IS NOT NULL THEN 1 ELSE 0 END as ya_evaluo
            FROM asignaciones a
            JOIN profesores p ON a.profesor_id = p.id
            LEFT JOIN evaluaciones e ON (e.cartel_id = a.cartel_id AND e.profesor_id = a.profesor_id)
            ORDER BY a.id ASC
        `);

        const mapaAsignados = {};
        asignacionesRows.forEach(a => {
            if (!mapaAsignados[a.cartel_id]) mapaAsignados[a.cartel_id] = [];
            mapaAsignados[a.cartel_id].push(a);
        });

        const resultado = rows.map(c => ({
            ...c,
            asignados: mapaAsignados[c.id] || []
        }));

        res.json(resultado);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Obtener todas las asignaciones de carteles a profesores (vista admin)
app.get('/api/admin/asignaciones', async (req, res) => {
    try {
        await limpiarAsignacionesDeAreasIncompatibles();
        const [rows] = await pool.query(`
            SELECT 
                a.id,
                a.cartel_id,
                a.profesor_id,
                c.titulo_cartel,
                c.clave,
                c.nombre_equipo,
                c.participantes,
                c.archivo_url,
                c.carrera as cartel_carrera,
                c.semestre as cartel_semestre,
                c.nivel as cartel_nivel,
                p.nombre as profesor_nombre,
                p.carrera as profesor_carrera,
                p.nivel_asignado as profesor_nivel,
                CASE WHEN e.id IS NOT NULL THEN 1 ELSE 0 END as ya_evaluo,
                e.puntaje_total,
                ROUND(COALESCE(NULLIF(e.estrellas_ponderadas, 0), e.puntaje_total / 20.0), 2) as estrellas_otorgadas
            FROM asignaciones a
            JOIN carteles c ON a.cartel_id = c.id
            JOIN profesores p ON a.profesor_id = p.id
            LEFT JOIN evaluaciones e ON (e.cartel_id = a.cartel_id AND e.profesor_id = a.profesor_id)
            ORDER BY a.id DESC
        `);
        res.json(rows);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Helper para verificar si un profesor (por ID o por nombre) es asesor de un cartel (soporta 1 o múltiples asesores)
function normalizarNombreComparacion(str = '') {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
}

function esProfesorAsesorDeCartel(cartelRow, profesorId, profesorNombre = '') {
    if (!cartelRow) return false;
    const pid = parseInt(profesorId);
    if (!isNaN(pid) && pid > 0) {
        if (Number(cartelRow.profesor_asesor_id) === pid) return true;
        if (cartelRow.profesores_asesores_ids) {
            const ids = String(cartelRow.profesores_asesores_ids)
                .split(',')
                .map(s => parseInt(s.trim()))
                .filter(n => !isNaN(n));
            if (ids.includes(pid)) return true;
        }
    }

    const nombreNorm = normalizarNombreComparacion(profesorNombre);
    if (nombreNorm) {
        const listaNombres = String(cartelRow.profesores_asesores_nombres || cartelRow.asesor_nombre || '')
            .split(',')
            .map(s => normalizarNombreComparacion(s))
            .filter(Boolean);
        if (listaNombres.includes(nombreNorm)) return true;
    }

    return false;
}

// Asignar manualmente un cartel a un profesor juez (por ID de cartel o por código/clave manual, máximo 3 jueces por cartel)
app.post('/api/admin/asignaciones', async (req, res) => {
    try {
        let cartelId = parseInt(req.body.cartel_id);
        const claveCartel = (req.body.clave_cartel || req.body.clave || '').trim().toUpperCase();
        const profesorId = parseInt(req.body.profesor_id);

        if (!profesorId) {
            return res.status(400).json({ error: "Debes seleccionar un profesor juez." });
        }

        let cartelRow = null;
        if (claveCartel) {
            const [cPorClave] = await pool.query('SELECT id, titulo_cartel, clave, carrera, profesor_asesor_id, profesores_asesores_ids, profesores_asesores_nombres FROM carteles WHERE LOWER(TRIM(clave)) = LOWER(?)', [claveCartel]);
            if (cPorClave.length === 0) {
                return res.status(404).json({ error: `No se encontró ningún cartel con el código/clave "${claveCartel}".` });
            }
            cartelRow = cPorClave[0];
            cartelId = cartelRow.id;
        } else if (cartelId) {
            const [cRows] = await pool.query('SELECT id, titulo_cartel, clave, carrera, profesor_asesor_id, profesores_asesores_ids, profesores_asesores_nombres FROM carteles WHERE id = ?', [cartelId]);
            if (cRows.length === 0) {
                return res.status(404).json({ error: "El cartel seleccionado no existe." });
            }
            cartelRow = cRows[0];
        } else {
            return res.status(400).json({ error: "Debes seleccionar un cartel o ingresar su código/clave." });
        }

        const [pRows] = await pool.query('SELECT id, nombre, carrera FROM profesores WHERE id = ?', [profesorId]);
        if (pRows.length === 0) {
            return res.status(404).json({ error: "El profesor seleccionado no existe." });
        }

        // Validar que el profesor y el cartel pertenezcan a la misma Área General (ej. un ingeniero solo puede calificar ingenierías, no negocios)
        if (!sonCarrerasDeMismaArea(pRows[0].carrera, cartelRow.carrera)) {
            const areaProfe = obtenerAreaGeneral(pRows[0].carrera) || pRows[0].carrera || 'General';
            const areaCartel = obtenerAreaGeneral(cartelRow.carrera) || cartelRow.carrera || 'General';
            return res.status(400).json({
                error: `Área incompatible: El profesor ${pRows[0].nombre} pertenece al área de ${areaProfe} (${pRows[0].carrera}), por lo que no puede evaluar el cartel "${cartelRow.titulo_cartel}" [${cartelRow.clave}] que pertenece al área de ${areaCartel} (${cartelRow.carrera}).`
            });
        }

        // Bloquear conflicto de interés: un profesor asesor del cartel no puede ser asignado como juez del mismo
        if (esProfesorAsesorDeCartel(cartelRow, pRows[0].id, pRows[0].nombre)) {
            return res.status(400).json({
                error: `Conflicto de interés: El profesor ${pRows[0].nombre} figura como asesor del cartel "${cartelRow.titulo_cartel}" [${cartelRow.clave}], por lo que no puede ser asignado como juez para calificarlo.`
            });
        }

        const [existente] = await pool.query(
            'SELECT id FROM asignaciones WHERE cartel_id = ? AND profesor_id = ?',
            [cartelId, profesorId]
        );
        if (existente.length > 0) {
            return res.status(400).json({ error: `El cartel "${cartelRow.titulo_cartel}" [${cartelRow.clave}] ya está asignado al profesor ${pRows[0].nombre}.` });
        }

        // Validar máximo de 3 jueces por cartel (mínimo 2, máximo 3)
        const [[conteoActual]] = await pool.query(
            'SELECT COUNT(*) as total FROM asignaciones WHERE cartel_id = ?',
            [cartelId]
        );
        if (conteoActual.total >= 3) {
            return res.status(400).json({
                error: `El cartel "${cartelRow.titulo_cartel}" [${cartelRow.clave}] ya tiene el máximo de 3 jueces asignados (${conteoActual.total}/3). Si deseas asignar otro, primero quita uno de los actuales.`
            });
        }

        const [result] = await pool.query(
            'INSERT INTO asignaciones (cartel_id, profesor_id) VALUES (?, ?)',
            [cartelId, profesorId]
        );

        const nuevoTotal = conteoActual.total + 1;
        res.json({
            id: result.insertId,
            mensaje: `¡Cartel "${cartelRow.titulo_cartel}" [${cartelRow.clave}] asignado manualmente a ${pRows[0].nombre}! (Jueces asignados: ${nuevoTotal} — Mín. 2 / Máx. 3)`
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Eliminar una asignación manual o automática de un profesor a un cartel
app.delete('/api/admin/asignaciones/:id', async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query('DELETE FROM asignaciones WHERE id = ?', [id]);
        res.json({ mensaje: "Asignación removida correctamente." });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});



// Helper para obtener los datos del Profesor / Juez autenticado (incluyendo su carrera/área)
async function obtenerProfesorJuezAutenticado(connOrPool, usuarioId, profesorId) {
    const uid = parseInt(usuarioId);
    const pid = parseInt(profesorId);

    if (pid && !isNaN(pid)) {
        const [pRows] = await connOrPool.query(
            'SELECT id, nombre, carrera FROM profesores WHERE id = ?',
            [pid]
        );
        if (pRows.length > 0) return pRows[0];
    }

    if (uid && !isNaN(uid)) {
        const [uRows] = await connOrPool.query(
            "SELECT id, nombre, carrera, rol, profesor_id FROM usuarios WHERE id = ? AND rol = 'profesor'",
            [uid]
        );
        if (uRows.length > 0) {
            const u = uRows[0];
            if (u.profesor_id) {
                const [pVinc] = await connOrPool.query(
                    'SELECT id, nombre, carrera FROM profesores WHERE id = ?',
                    [u.profesor_id]
                );
                if (pVinc.length > 0) return pVinc[0];
            }
            return { id: u.profesor_id || null, nombre: u.nombre, carrera: u.carrera || 'Ingeniería' };
        }
    }

    return null;
}

// Helper para verificar que una petición provenga de un Profesor / Juez autenticado
async function verificarAccesoProfesorJuez(connOrPool, usuarioId, profesorId) {
    const profe = await obtenerProfesorJuezAutenticado(connOrPool, usuarioId, profesorId);
    return Boolean(profe);
}

// Obtener detalles de un cartel por su clave (exclusivo para profesores/jueces desde su dashboard y de su misma Área General)
app.get('/api/carteles/clave/:clave', async (req, res) => {
    try {
        const usuarioId = req.query.usuario_id;
        const profesorId = req.query.profesor_id;

        const profeAutenticado = await obtenerProfesorJuezAutenticado(pool, usuarioId, profesorId);
        if (!profeAutenticado) {
            return res.status(403).json({
                error: "Acceso denegado: Solo los profesores/jueces con sesión iniciada pueden consultar y evaluar carteles mediante clave."
            });
        }

        const clave = (req.params.clave || '').trim();
        if (!clave) return res.status(400).json({ error: "Por favor proporciona la clave del cartel." });

        const [carteles] = await pool.query(
            `SELECT c.*, 
                    (SELECT COUNT(*) FROM evaluaciones e WHERE e.cartel_id = c.id) as total_evaluaciones,
                    COALESCE(NULLIF(c.profesores_asesores_nombres, ''), (SELECT nombre FROM profesores p WHERE p.id = c.profesor_asesor_id)) as asesor_nombre
             FROM carteles c
             WHERE LOWER(TRIM(c.clave)) = LOWER(TRIM(?))`,
            [clave]
        );

        if (carteles.length === 0) {
            return res.status(404).json({ error: "No se encontró ningún cartel con esa clave de acceso." });
        }

        const cartel = carteles[0];

        // Bloquear si el cartel pertenece a otra Área General distinta a la del profesor (ej. un ingeniero no puede evaluar negocios)
        if (!sonCarrerasDeMismaArea(profeAutenticado.carrera, cartel.carrera)) {
            const areaProfe = obtenerAreaGeneral(profeAutenticado.carrera) || profeAutenticado.carrera || 'General';
            const areaCartel = obtenerAreaGeneral(cartel.carrera) || cartel.carrera || 'General';
            return res.status(403).json({
                error: `Área incompatible: Tu perfil pertenece al área de ${areaProfe} (${profeAutenticado.carrera}), por lo que solo puedes calificar carteles de ${areaProfe}. El cartel "${cartel.titulo_cartel}" [${cartel.clave}] pertenece al área de ${areaCartel} (${cartel.carrera}).`
            });
        }

        // Bloquear si el profesor figura como asesor de este cartel
        if (esProfesorAsesorDeCartel(cartel, profeAutenticado.id, profeAutenticado.nombre)) {
            return res.status(400).json({
                error: `Conflicto de interés: Figuras como profesor asesor del cartel "${cartel.titulo_cartel}" [${cartel.clave}], por lo que no puedes evaluarlo como juez.`
            });
        }

        // Obtener profesores asignados al cartel y quién ya evaluó vs quién está pendiente (para tomar su lugar)
        const [asignados] = await pool.query(
            `SELECT p.id, p.nombre, p.carrera,
                    CASE WHEN e.id IS NOT NULL THEN 1 ELSE 0 END as ya_evaluo
             FROM asignaciones a
             JOIN profesores p ON a.profesor_id = p.id
             LEFT JOIN evaluaciones e ON (e.cartel_id = a.cartel_id AND e.profesor_id = a.profesor_id)
             WHERE a.cartel_id = ?`,
            [cartel.id]
        );

        const estadoCalif = await obtenerEstadoCalificaciones(true);

        res.json({
            cartel,
            asignados,
            calificaciones_abiertas: estadoCalif.abiertas,
            ya_completo_3: cartel.total_evaluaciones >= 3,
            puede_evaluar: estadoCalif.abiertas && cartel.total_evaluaciones < 3
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Eliminar un cartel individual y sus datos
app.delete('/api/carteles/:id', async (req, res) => {
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const { id } = req.params;

        const [[cartel]] = await connection.execute('SELECT archivo_url FROM carteles WHERE id = ?', [id]);
        if (!cartel) {
            await connection.rollback();
            return res.status(404).json({ error: "Cartel no encontrado" });
        }

        await connection.execute('DELETE FROM asignaciones WHERE cartel_id = ?', [id]);
        await connection.execute('DELETE FROM evaluaciones WHERE cartel_id = ?', [id]);
        await connection.execute('DELETE FROM carteles WHERE id = ?', [id]);

        await connection.commit();

        if (cartel.archivo_url) {
            const fileName = path.basename(cartel.archivo_url);
            const filePath = path.join(uploadsDir, fileName);
            if (fs.existsSync(filePath)) {
                try { fs.unlinkSync(filePath); } catch (e) { console.warn("No se pudo borrar archivo:", e.message); }
            }
        }

        res.json({ mensaje: "Cartel y evaluaciones eliminados correctamente" });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (e) {}
        }
        res.status(400).json({ error: err.message });
    } finally {
        if (connection) connection.release();
    }
});

// Eliminar todos los carteles antiguos (limpieza general)
app.delete('/api/admin/carteles/todos', async (req, res) => {
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [carteles] = await connection.execute('SELECT archivo_url FROM carteles');

        await connection.execute('DELETE FROM asignaciones');
        await connection.execute('DELETE FROM evaluaciones');
        await connection.execute('DELETE FROM carteles');

        await connection.commit();

        for (const c of carteles) {
            if (c.archivo_url) {
                const fileName = path.basename(c.archivo_url);
                const filePath = path.join(uploadsDir, fileName);
                if (fs.existsSync(filePath)) {
                    try { fs.unlinkSync(filePath); } catch (e) {}
                }
            }
        }

        res.json({ mensaje: `Se eliminaron ${carteles.length} carteles y se limpiaron todas sus asignaciones y evaluaciones.` });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (e) {}
        }
        res.status(400).json({ error: err.message });
    } finally {
        if (connection) connection.release();
    }
});

// Asignar o cambiar manualmente el código/clave de un cartel (o generar uno aleatorio numérico según el nivel)
app.put('/api/admin/carteles/:id/clave', async (req, res) => {
    try {
        const { id } = req.params;
        const { clave, generar_automatico } = req.body || {};

        const [cRows] = await pool.query('SELECT id, titulo_cartel, clave, nivel FROM carteles WHERE id = ?', [id]);
        if (cRows.length === 0) {
            return res.status(404).json({ error: "Cartel no encontrado." });
        }

        const nivelCartel = [1, 2, 3].includes(Number(cRows[0].nivel)) ? Number(cRows[0].nivel) : 1;
        let nuevaClave = '';
        if (generar_automatico) {
            nuevaClave = generarClaveAleatoria(nivelCartel);
            let existe = true;
            while (existe) {
                const [dup] = await pool.query('SELECT id FROM carteles WHERE LOWER(TRIM(clave)) = LOWER(?) AND id != ?', [nuevaClave, id]);
                if (dup.length === 0) existe = false;
                else nuevaClave = generarClaveAleatoria(nivelCartel);
            }
        } else {
            const validacion = validarYNormalizarClaveManual(clave, nivelCartel);
            if (!validacion.ok) {
                return res.status(400).json({ error: validacion.error });
            }
            if (validacion.vacia) {
                return res.status(400).json({ error: `Por favor escribe el código numérico (debe empezar con ${nivelCartel} para Nivel ${nivelCartel}) o usa el botón para generarlo al azar.` });
            }
            nuevaClave = validacion.clave;
            const [dup] = await pool.query('SELECT id, titulo_cartel FROM carteles WHERE LOWER(TRIM(clave)) = LOWER(?) AND id != ?', [nuevaClave, id]);
            if (dup.length > 0) {
                return res.status(400).json({ error: `El código "${nuevaClave}" ya está asignado a otro cartel ("${dup[0].titulo_cartel}").` });
            }
        }

        await pool.query('UPDATE carteles SET clave = ? WHERE id = ?', [nuevaClave, id]);

        res.json({
            mensaje: `Código del cartel "${cRows[0].titulo_cartel}" (Nivel ${nivelCartel}) actualizado exitosamente a: ${nuevaClave}`,
            clave: nuevaClave
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Control en memoria para bloquear peticiones duplicadas concurrentes al registrar carteles (evita duplicados por múltiples clics o internet lento)
const enviosCartelesEnCurso = new Set();

// Helper para procesar múltiples profesores asesores (IDs de catálogo + nombres escritos manualmente)
async function procesarAsesoresCartel(body) {
    const idsSet = new Set();
    const nombresSet = new Set();

    // 1. Extraer IDs de profesores enviados (como arreglo JSON, lista separada por comas o profesor_asesor_id único)
    const rawIds = body.profesores_asesores_ids || body.asesores_ids || body.profesor_asesor_id || '';
    let listaIds = [];
    if (Array.isArray(rawIds)) {
        listaIds = rawIds;
    } else if (typeof rawIds === 'string' && rawIds.trim()) {
        const str = rawIds.trim();
        if (str.startsWith('[')) {
            try { listaIds = JSON.parse(str); } catch (e) { listaIds = str.split(','); }
        } else {
            listaIds = str.split(',');
        }
    } else if (typeof rawIds === 'number') {
        listaIds = [rawIds];
    }

    for (const item of listaIds) {
        const idNum = parseInt(item);
        if (!isNaN(idNum) && idNum > 0) {
            idsSet.add(idNum);
        }
    }

    // 2. Consultar nombres en BD de esos IDs
    const idsArray = Array.from(idsSet);
    if (idsArray.length > 0 && pool) {
        try {
            const placeholders = idsArray.map(() => '?').join(',');
            const [rows] = await pool.query(`SELECT id, nombre FROM profesores WHERE id IN (${placeholders})`, idsArray);
            const mapaNombres = {};
            rows.forEach(r => { mapaNombres[r.id] = convertirMayusculas(r.nombre); });
            idsArray.forEach(id => {
                if (mapaNombres[id]) nombresSet.add(mapaNombres[id]);
            });
        } catch (e) {}
    }

    // 3. Extraer nombres manuales/adicionales enviados en profesores_asesores_nombres
    const rawNombres = body.profesores_asesores_nombres || body.asesores_nombres || '';
    let listaNombres = [];
    if (Array.isArray(rawNombres)) {
        listaNombres = rawNombres;
    } else if (typeof rawNombres === 'string' && rawNombres.trim()) {
        const str = rawNombres.trim();
        if (str.startsWith('[')) {
            try { listaNombres = JSON.parse(str); } catch (e) { listaNombres = str.split(','); }
        } else {
            listaNombres = str.split(',');
        }
    }

    for (const nom of listaNombres) {
        const limpio = convertirMayusculas(String(nom || ''));
        if (limpio) {
            nombresSet.add(limpio);
        }
    }

    const nombresFinales = Array.from(nombresSet);
    return {
        primerId: idsArray.length > 0 ? idsArray[0] : null,
        idsTexto: idsArray.length > 0 ? idsArray.join(',') : null,
        nombresTexto: nombresFinales.length > 0 ? nombresFinales.join(', ') : null
    };
}

// Actualizar profesores asesores de un cartel existente (desde Admin)
app.put('/api/admin/carteles/:id/asesores', async (req, res) => {
    try {
        const { id } = req.params;
        const [cRows] = await pool.query('SELECT id, titulo_cartel FROM carteles WHERE id = ?', [id]);
        if (cRows.length === 0) {
            return res.status(404).json({ error: "Cartel no encontrado." });
        }

        const infoAsesores = await procesarAsesoresCartel(req.body || {});
        await pool.query(
            'UPDATE carteles SET profesor_asesor_id = ?, profesores_asesores_ids = ?, profesores_asesores_nombres = ? WHERE id = ?',
            [infoAsesores.primerId, infoAsesores.idsTexto, infoAsesores.nombresTexto, id]
        );

        // Si alguno de los nuevos profesores asesores estaba asignado como juez de este cartel, remover esa asignación para evitar conflicto de interés
        const cartelSimulado = {
            profesor_asesor_id: infoAsesores.primerId,
            profesores_asesores_ids: infoAsesores.idsTexto,
            profesores_asesores_nombres: infoAsesores.nombresTexto
        };
        const [asigsActuales] = await pool.query(
            `SELECT a.id, a.profesor_id, p.nombre
             FROM asignaciones a
             JOIN profesores p ON a.profesor_id = p.id
             WHERE a.cartel_id = ?`,
            [id]
        );
        let removidasPorConflicto = 0;
        for (const asig of asigsActuales) {
            if (esProfesorAsesorDeCartel(cartelSimulado, asig.profesor_id, asig.nombre)) {
                await pool.query('DELETE FROM asignaciones WHERE id = ?', [asig.id]);
                removidasPorConflicto++;
            }
        }

        const notaRemovidas = removidasPorConflicto > 0
            ? ` (Se removieron automáticamente ${removidasPorConflicto} asignación(es) de juez que ahora figuran como asesores de este cartel).`
            : '';

        res.json({
            mensaje: `Profesores asesores del cartel "${cRows[0].titulo_cartel}" actualizados correctamente.${notaRemovidas}`,
            asesor_nombre: infoAsesores.nombresTexto || 'Sin Asesor Asignado',
            profesores_asesores_ids: infoAsesores.idsTexto,
            profesores_asesores_nombres: infoAsesores.nombresTexto
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Registrar nuevo cartel por Nivel de Madurez (Nivel 1, 2 o 3), múltiples asesores y bloqueo anti-duplicados
app.post('/api/carteles', upload.single('archivo_pdf'), async (req, res) => {
    const limpiarArchivoSubido = () => {
        if (req.file && req.file.path && fs.existsSync(req.file.path)) {
            try { fs.unlinkSync(req.file.path); } catch (e) {}
        }
    };

    const tituloLimpio = ((req.body && req.body.titulo_cartel) || '').trim();
    const equipoRaw = ((req.body && req.body.nombre_equipo) || '').trim();
    const llaveEnvio = `${tituloLimpio.toLowerCase()}||${equipoRaw.toLowerCase()}`;

    if (tituloLimpio && enviosCartelesEnCurso.has(llaveEnvio)) {
        limpiarArchivoSubido();
        return res.status(429).json({
            error: "El registro de este cartel ya se está procesando. Por favor espera unos segundos y no presiones enviar varias veces."
        });
    }

    if (tituloLimpio) {
        enviosCartelesEnCurso.add(llaveEnvio);
    }

    try {
        const { nombre_equipo, participantes, carrera, nivel: nivelBody, semestre, usuario_id, clave_manual } = req.body;
        const archivo_url = req.file ? `/uploads/${req.file.filename}` : '';

        if (!tituloLimpio || !equipoRaw) {
            limpiarArchivoSubido();
            return res.status(400).json({ error: "El título del cartel y el nombre del equipo son obligatorios." });
        }

        // Determinar el Nivel por Nivel de Madurez (1: Solo texto/teórico, 2: Prototipo, 3: Producto listo para venta)
        let nivel = parseInt(nivelBody);
        if (isNaN(nivel) || nivel < 1 || nivel > 3) {
            const semFallback = parseInt(semestre);
            if (!isNaN(semFallback) && semFallback >= 4 && semFallback <= 6) nivel = 2;
            else if (!isNaN(semFallback) && semFallback >= 7) nivel = 3;
            else nivel = 1;
        }
        const sem = 1; // Semestres eliminados; se conserva valor 1 por compatibilidad de esquema

        const equipoCap = capitalizarNombre(equipoRaw);
        // Requerimiento: todas las letras de los alumnos se hacen mayúsculas (ej. gabriel guerrero -> GABRIEL GUERRERO)
        const participantesMayus = convertirMayusculas((participantes || '').trim());
        const listaParticipantes = participantesMayus.split(',').map(p => p.trim()).filter(Boolean);
        if (listaParticipantes.length === 0) {
            limpiarArchivoSubido();
            return res.status(400).json({ error: "Debes registrar al menos un integrante en el equipo." });
        }
        if (listaParticipantes.length > 5) {
            limpiarArchivoSubido();
            return res.status(400).json({ error: "El equipo puede tener un máximo de 5 integrantes." });
        }
        const usrId = usuario_id ? parseInt(usuario_id) : null;

        // Verificar en BD que no sea un cartel duplicado (mismo título y mismo equipo, o mismo título y mismos participantes)
        const [duplicadosCartel] = await pool.query(
            `SELECT id, clave, titulo_cartel FROM carteles 
             WHERE LOWER(TRIM(titulo_cartel)) = LOWER(?) 
               AND (LOWER(TRIM(nombre_equipo)) = LOWER(?) OR UPPER(TRIM(participantes)) = UPPER(?))
             LIMIT 1`,
            [tituloLimpio, equipoCap, participantesMayus]
        );
        if (duplicadosCartel.length > 0) {
            limpiarArchivoSubido();
            return res.status(400).json({
                error: `Este cartel ("${duplicadosCartel[0].titulo_cartel}") ya se encuentra registrado con la clave ${duplicadosCartel[0].clave}. No es necesario enviarlo de nuevo.`
            });
        }

        // Procesar uno o varios profesores asesores
        const infoAsesores = await procesarAsesoresCartel(req.body);

        // Soportar código/clave manual numérico o generar clave única al azar según el nivel (1, 2 o 3)
        let claveGenerada = '';
        const validacionClave = validarYNormalizarClaveManual(clave_manual, nivel);
        if (!validacionClave.ok) {
            limpiarArchivoSubido();
            return res.status(400).json({ error: validacionClave.error });
        }

        if (!validacionClave.vacia) {
            claveGenerada = validacionClave.clave;
            const [dup] = await pool.query('SELECT id, titulo_cartel FROM carteles WHERE LOWER(TRIM(clave)) = LOWER(?)', [claveGenerada]);
            if (dup.length > 0) {
                limpiarArchivoSubido();
                return res.status(400).json({ error: `El código "${claveGenerada}" ya está en uso por otro cartel ("${dup[0].titulo_cartel}"). Ingresa otro código numérico que empiece con ${nivel} o déjalo en blanco para generarlo al azar.` });
            }
        } else {
            claveGenerada = generarClaveAleatoria(nivel);
            let existeClave = true;
            while (existeClave) {
                const [existentes] = await pool.query('SELECT id FROM carteles WHERE clave = ?', [claveGenerada]);
                if (existentes.length === 0) {
                    existeClave = false;
                } else {
                    claveGenerada = generarClaveAleatoria(nivel);
                }
            }
        }

        const carreraCartel = normalizarCarreraIndividual(carrera) || 'Ingeniería';
        const query = `INSERT INTO carteles (usuario_id, nombre_equipo, participantes, carrera, semestre, nivel, titulo_cartel, clave, archivo_url, profesor_asesor_id, profesores_asesores_ids, profesores_asesores_nombres) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
        const [result] = await pool.query(query, [
            usrId,
            equipoCap,
            participantesMayus,
            carreraCartel,
            sem,
            nivel,
            tituloLimpio,
            claveGenerada,
            archivo_url,
            infoAsesores.primerId,
            infoAsesores.idsTexto,
            infoAsesores.nombresTexto
        ]);

        res.json({ 
            id: result.insertId, 
            clave: claveGenerada,
            nivel,
            asesores: infoAsesores.nombresTexto || 'Sin Profesor Asesor',
            mensaje: `Cartel registrado con éxito en Nivel ${nivel}. Clave asignada: ${claveGenerada}` 
        });
    } catch (err) {
        limpiarArchivoSubido();
        res.status(400).json({ error: err.message });
    } finally {
        if (tituloLimpio) {
            enviosCartelesEnCurso.delete(llaveEnvio);
        }
    }
});

// Repartir carteles entre profesores jueces (mínimo 2 jueces y máximo 3 jueces por cartel)
async function ejecutarRepartoCarteles(req, res) {
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        await connection.execute('DELETE FROM asignaciones');

        const [carteles] = await connection.execute('SELECT id, titulo_cartel, nivel, carrera, profesor_asesor_id, profesores_asesores_ids, profesores_asesores_nombres FROM carteles');
        const [profesores] = await connection.execute('SELECT id, nombre, nivel_asignado, carrera FROM profesores');

        if (carteles.length === 0) {
            await connection.rollback();
            return res.status(400).json({ error: "No hay carteles registrados para repartir." });
        }

        const cargaProfesores = {};
        profesores.forEach(p => cargaProfesores[p.id] = 0);

        for (const cartel of carteles) {
            const idsAsesores = new Set();
            if (cartel.profesor_asesor_id) idsAsesores.add(Number(cartel.profesor_asesor_id));
            if (cartel.profesores_asesores_ids) {
                String(cartel.profesores_asesores_ids).split(',').forEach(x => {
                    const n = parseInt(x.trim());
                    if (!isNaN(n)) idsAsesores.add(n);
                });
            }
            const nombresAsesores = new Set(
                String(cartel.profesores_asesores_nombres || '')
                    .split(',')
                    .map(s => s.trim().toLowerCase())
                    .filter(Boolean)
            );

            const areaGeneralCartel = obtenerAreaGeneral(cartel.carrera) || cartel.carrera;

            const candidatosValidos = profesores.filter(p => 
                p.carrera && cartel.carrera &&
                sonCarrerasDeMismaArea(p.carrera, cartel.carrera) &&
                !idsAsesores.has(Number(p.id)) &&
                !nombresAsesores.has((p.nombre || '').trim().toLowerCase()) &&
                !esProfesorAsesorDeCartel(cartel, p.id, p.nombre)
            );

            if (candidatosValidos.length < 2) {
                const etiquetaCarrera = normalizarTextoCarrera(cartel.carrera) !== normalizarTextoCarrera(areaGeneralCartel)
                    ? `${cartel.carrera} (Área: ${areaGeneralCartel})`
                    : areaGeneralCartel;
                throw new Error(
                    `El cartel "${cartel.titulo_cartel}" (${etiquetaCarrera}, Nivel ${cartel.nivel}) requiere mínimo 2 profesores jueces (máximo 3) del área de ${areaGeneralCartel} (distintos a sus profesores asesores). Disponibles actualmente: ${candidatosValidos.length}. Asigna o registra al menos 2 profesores del área de ${areaGeneralCartel}.`
                );
            }

            candidatosValidos.sort((a, b) => {
                const diffCarga = cargaProfesores[a.id] - cargaProfesores[b.id];
                if (diffCarga !== 0) return diffCarga;
                // En empate de carga, priorizar al profesor especializado en una sola área para dejar a los multidisciplinarios disponibles para otras áreas que los necesiten
                const numAreasA = obtenerAreasGenerales(a.carrera).length || 1;
                const numAreasB = obtenerAreasGenerales(b.carrera).length || 1;
                if (numAreasA !== numAreasB) return numAreasA - numAreasB;
                // En caso de empate, dar preferencia si incluye exactamente la carrera específica del cartel
                const carrerasA = dividirCarrerasProfesor(a.carrera).map(normalizarTextoCarrera);
                const carrerasB = dividirCarrerasProfesor(b.carrera).map(normalizarTextoCarrera);
                const exactoA = carrerasA.includes(normalizarTextoCarrera(cartel.carrera)) ? 0 : 1;
                const exactoB = carrerasB.includes(normalizarTextoCarrera(cartel.carrera)) ? 0 : 1;
                return exactoA - exactoB;
            });
            // Asignar mínimo 2 y máximo 3 jueces
            const asignados = candidatosValidos.slice(0, 3);

            for (const profe of asignados) {
                await connection.execute('INSERT INTO asignaciones (cartel_id, profesor_id) VALUES (?, ?)', [cartel.id, profe.id]);
                cargaProfesores[profe.id]++;
            }
        }

        await connection.commit();
        res.json({ mensaje: "¡Carteles repartidos exitosamente entre los profesores jueces (mínimo 2 y máximo 3 jueces por cartel)!" });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (e) {}
        }
        res.status(400).json({ error: err.message });
    } finally {
        if (connection) connection.release();
    }
}

app.post('/api/admin/repartir-carteles', ejecutarRepartoCarteles);
app.post('/api/admin/cerrar-y-asignar', ejecutarRepartoCarteles);

app.get('/api/profesores/:profesor_id/carteles-asignados', async (req, res) => {
    try {
        const { profesor_id } = req.params;
        const [pRows] = await pool.query('SELECT id, carrera FROM profesores WHERE id = ?', [profesor_id]);
        const profeCarrera = pRows.length > 0 ? pRows[0].carrera : '';

        const query = `
            SELECT c.*, 
                   a.id as asignacion_id,
                   COALESCE(NULLIF(c.profesores_asesores_nombres, ''), (SELECT nombre FROM profesores p WHERE p.id = c.profesor_asesor_id)) as asesor_nombre,
                   (SELECT COUNT(*) FROM evaluaciones e2 WHERE e2.cartel_id = c.id) as total_evaluaciones
            FROM asignaciones a
            JOIN carteles c ON a.cartel_id = c.id
            LEFT JOIN evaluaciones e ON (e.cartel_id = c.id AND e.profesor_id = a.profesor_id)
            WHERE a.profesor_id = ? AND e.id IS NULL
        `;
        const [rows] = await pool.query(query, [profesor_id]);

        // Filtrar únicamente los carteles que pertenecen a la misma Área General del profesor (y limpiar asignaciones incompatibles si existían)
        const compatibles = [];
        for (const row of rows) {
            if (!profeCarrera || sonCarrerasDeMismaArea(profeCarrera, row.carrera)) {
                compatibles.push(row);
            } else if (row.asignacion_id) {
                try { await pool.query('DELETE FROM asignaciones WHERE id = ?', [row.asignacion_id]); } catch (e) {}
            }
        }

        res.json(compatibles);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Control en memoria para evitar evaluaciones duplicadas por doble clic
const enviosEvaluacionesEnCurso = new Set();

// Evaluar por profesor asignado (Rúbrica Oficial de 12 Criterios Ponderados)
app.post('/api/evaluar', async (req, res) => {
    const { cartel_id, profesor_id } = req.body || {};
    const llaveEval = `${cartel_id}||${profesor_id}`;
    if (enviosEvaluacionesEnCurso.has(llaveEval)) {
        return res.status(429).json({ error: "Tu evaluación ya se está guardando. Por favor espera unos segundos." });
    }
    enviosEvaluacionesEnCurso.add(llaveEval);

    try {
        const estadoCalif = await obtenerEstadoCalificaciones(true);
        if (!estadoCalif.abiertas) {
            return res.status(403).json({
                error: "Las calificaciones están cerradas porque el evento ha finalizado. Ya no se reciben más evaluaciones.",
                calificaciones_cerradas: true
            });
        }

        const resultadoRubrica = calcularPuntajeRubrica(req.body);

        if (!resultadoRubrica.valido) {
            return res.status(400).json({ error: resultadoRubrica.error });
        }

        // Verificar que este profesor pertenezca a la misma Área General que el cartel y que no sea asesor del mismo
        const [cRowsEval] = await pool.query(
            'SELECT id, titulo_cartel, clave, carrera, profesor_asesor_id, profesores_asesores_ids, profesores_asesores_nombres FROM carteles WHERE id = ?',
            [cartel_id]
        );
        const [pRowsEval] = await pool.query('SELECT id, nombre, carrera FROM profesores WHERE id = ?', [profesor_id]);
        if (cRowsEval.length > 0 && pRowsEval.length > 0) {
            if (!sonCarrerasDeMismaArea(pRowsEval[0].carrera, cRowsEval[0].carrera)) {
                const areaProfe = obtenerAreaGeneral(pRowsEval[0].carrera) || pRowsEval[0].carrera || 'General';
                const areaCartel = obtenerAreaGeneral(cRowsEval[0].carrera) || cRowsEval[0].carrera || 'General';
                return res.status(403).json({
                    error: `Área incompatible: Tu perfil pertenece al área de ${areaProfe} (${pRowsEval[0].carrera}), por lo que solo puedes evaluar carteles de ${areaProfe}, no de ${areaCartel} (${cRowsEval[0].carrera}).`
                });
            }
            if (esProfesorAsesorDeCartel(cRowsEval[0], pRowsEval[0].id, pRowsEval[0].nombre)) {
                return res.status(400).json({
                    error: `Conflicto de interés: No puedes evaluar el cartel "${cRowsEval[0].titulo_cartel}" [${cRowsEval[0].clave}] porque figuras como profesor asesor del mismo.`
                });
            }
        }

        // Verificar que este profesor no haya evaluado ya este mismo cartel
        const [yaEvaluo] = await pool.query(`SELECT id FROM evaluaciones WHERE cartel_id = ? AND profesor_id = ?`, [cartel_id, profesor_id]);
        if (yaEvaluo.length > 0) {
            return res.status(400).json({ error: "Ya habías registrado una evaluación para este cartel anteriormente." });
        }

        const [conteo] = await pool.query(`SELECT COUNT(*) as total FROM evaluaciones WHERE cartel_id = ?`, [cartel_id]);
        if (conteo[0].total >= 3) {
            return res.status(400).json({ error: "Este cartel ya cuenta con sus 3 evaluaciones completadas." });
        }

        const v = resultadoRubrica.valores;
        const comentariosTexto = String(req.body.comentarios || '').trim().slice(0, 2000) || null;
        const query = `
            INSERT INTO evaluaciones (
                cartel_id, profesor_id,
                r1, r2, r3, r4, r5, r6, r7, r8, r9, r10, r11, r12,
                escala_max, estrellas_ponderadas, puntaje_total, comentarios
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        await pool.query(query, [
            cartel_id, profesor_id,
            v.r1, v.r2, v.r3, v.r4, v.r5, v.r6, v.r7, v.r8, v.r9, v.r10, v.r11, v.r12,
            resultadoRubrica.escala_max,
            resultadoRubrica.estrellas_ponderadas,
            resultadoRubrica.puntaje_total,
            comentariosTexto
        ]);

        res.json({
            mensaje: "Evaluación registrada con éxito",
            estrellas_ponderadas: resultadoRubrica.estrellas_ponderadas,
            puntaje_total: resultadoRubrica.puntaje_total
        });
    } catch (err) {
        res.status(400).json({ error: "Error o ya habías evaluado este cartel." });
    } finally {
        enviosEvaluacionesEnCurso.delete(llaveEval);
    }
});

// Evaluar por Maestro Invitado mediante Clave (Exclusivo desde el Dashboard de Profesores/Jueces)
app.post('/api/evaluar-invitado', async (req, res) => {
    let connection;
    try {
        const estadoCalif = await obtenerEstadoCalificaciones(true);
        if (!estadoCalif.abiertas) {
            return res.status(403).json({
                error: "Las calificaciones están cerradas porque el evento ha finalizado. Ya no se reciben más evaluaciones.",
                calificaciones_cerradas: true
            });
        }

        connection = await pool.getConnection();
        await connection.beginTransaction();
        const { clave, nombre_maestro, suplir_profesor_id, usuario_id, profesor_id } = req.body;

        const autorizado = await verificarAccesoProfesorJuez(connection, usuario_id, profesor_id);
        if (!autorizado) {
            await connection.rollback();
            return res.status(403).json({
                error: "Acceso denegado: Solo los profesores/jueces con sesión activa pueden registrar evaluaciones de maestro invitado."
            });
        }

        if (!clave || !String(clave).trim()) {
            await connection.rollback();
            return res.status(400).json({ error: "La clave del cartel es requerida." });
        }

        const resultadoRubrica = calcularPuntajeRubrica(req.body);
        if (!resultadoRubrica.valido) {
            await connection.rollback();
            return res.status(400).json({ error: resultadoRubrica.error });
        }

        // Buscar cartel por clave
        const [carteles] = await connection.execute(
            'SELECT id, nivel, carrera, titulo_cartel, clave, profesor_asesor_id, profesores_asesores_ids, profesores_asesores_nombres FROM carteles WHERE LOWER(TRIM(clave)) = LOWER(TRIM(?))',
            [clave.trim()]
        );
        if (carteles.length === 0) {
            await connection.rollback();
            return res.status(404).json({ error: "No se encontró ningún cartel con esa clave." });
        }
        const cartel = carteles[0];

        // Validar conteo de evaluaciones (< 3)
        const [[conteo]] = await connection.execute('SELECT COUNT(*) as total FROM evaluaciones WHERE cartel_id = ?', [cartel.id]);
        if (conteo.total >= 3) {
            await connection.rollback();
            return res.status(400).json({ error: "Este cartel ya cuenta con sus 3 evaluaciones completadas." });
        }

        // Resolver profesor automáticamente desde la cuenta activa (profesor_id / usuario_id) o fallback a nombre_maestro
        let profesorId = null;
        let nombreFormateado = '';
        let carreraProfesor = '';

        if (profesor_id && !isNaN(parseInt(profesor_id))) {
            const [pDirecto] = await connection.execute(
                'SELECT id, nombre, carrera FROM profesores WHERE id = ?',
                [parseInt(profesor_id)]
            );
            if (pDirecto.length > 0) {
                profesorId = pDirecto[0].id;
                nombreFormateado = capitalizarNombre(pDirecto[0].nombre);
                carreraProfesor = pDirecto[0].carrera || '';
            }
        }

        if (!profesorId && usuario_id && !isNaN(parseInt(usuario_id))) {
            const [uRows] = await connection.execute(
                'SELECT id, nombre, carrera, profesor_id FROM usuarios WHERE id = ?',
                [parseInt(usuario_id)]
            );
            if (uRows.length > 0) {
                const u = uRows[0];
                if (u.profesor_id) {
                    const [pVinc] = await connection.execute(
                        'SELECT id, nombre, carrera FROM profesores WHERE id = ?',
                        [u.profesor_id]
                    );
                    if (pVinc.length > 0) {
                        profesorId = pVinc[0].id;
                        nombreFormateado = capitalizarNombre(pVinc[0].nombre);
                        carreraProfesor = pVinc[0].carrera || '';
                    }
                }
                if (!nombreFormateado && u.nombre) {
                    nombreFormateado = capitalizarNombre(u.nombre.trim());
                }
                if (!carreraProfesor && u.carrera) {
                    carreraProfesor = u.carrera;
                }
            }
        }

        if (!nombreFormateado && nombre_maestro && String(nombre_maestro).trim()) {
            nombreFormateado = capitalizarNombre(String(nombre_maestro).trim());
        }

        if (!profesorId) {
            if (!nombreFormateado) {
                await connection.rollback();
                return res.status(400).json({ error: "No se pudo identificar la cuenta del profesor evaluador." });
            }
            const [existentes] = await connection.execute(
                'SELECT id, nombre, carrera FROM profesores WHERE LOWER(TRIM(nombre)) = LOWER(TRIM(?))',
                [nombreFormateado]
            );
            if (existentes.length > 0) {
                profesorId = existentes[0].id;
                nombreFormateado = capitalizarNombre(existentes[0].nombre);
                carreraProfesor = existentes[0].carrera || carreraProfesor;
            } else {
                const [nuevoProfe] = await connection.execute(
                    'INSERT INTO profesores (nombre, carrera, nivel_asignado, password) VALUES (?, ?, ?, ?)',
                    [nombreFormateado, carreraProfesor || cartel.carrera || 'Ingeniería', cartel.nivel || 1, 'invitado123']
                );
                profesorId = nuevoProfe.insertId;
            }
        }

        // Bloquear si el profesor pertenece a otra Área General distinta a la del cartel (ej. un ingeniero no puede evaluar un cartel de negocios)
        if (carreraProfesor && !sonCarrerasDeMismaArea(carreraProfesor, cartel.carrera)) {
            await connection.rollback();
            const areaProfe = obtenerAreaGeneral(carreraProfesor) || carreraProfesor || 'General';
            const areaCartel = obtenerAreaGeneral(cartel.carrera) || cartel.carrera || 'General';
            return res.status(403).json({
                error: `Área incompatible: El profesor ${nombreFormateado} pertenece al área de ${areaProfe} (${carreraProfesor}), por lo que solo puede evaluar carteles de ${areaProfe}. El cartel "${cartel.titulo_cartel}" [${cartel.clave}] pertenece al área de ${areaCartel} (${cartel.carrera}).`
            });
        }

        // Bloquear conflicto de interés si el profesor invitado o el profesor en sesión es asesor del cartel
        if (esProfesorAsesorDeCartel(cartel, profesorId, nombreFormateado) || (profesor_id && esProfesorAsesorDeCartel(cartel, profesor_id, ''))) {
            await connection.rollback();
            return res.status(400).json({
                error: `Conflicto de interés: El profesor ${nombreFormateado} figura como asesor del cartel "${cartel.titulo_cartel}" [${cartel.clave}], por lo que no puede evaluarlo como juez.`
            });
        }

        // Verificar si este profesor ya evaluó este cartel
        const [yaEvaluado] = await connection.execute(
            'SELECT id FROM evaluaciones WHERE cartel_id = ? AND profesor_id = ?',
            [cartel.id, profesorId]
        );
        if (yaEvaluado.length > 0) {
            await connection.rollback();
            return res.status(400).json({ error: `El maestro ${nombreFormateado} ya registró una calificación previa para este cartel.` });
        }

        // Si se indicó a qué profesor ausente está supliendo:
        if (suplir_profesor_id) {
            // Reemplazar la asignación del profesor ausente por la del profesor invitado
            await connection.execute(
                'UPDATE asignaciones SET profesor_id = ? WHERE cartel_id = ? AND profesor_id = ?',
                [profesorId, cartel.id, parseInt(suplir_profesor_id)]
            );
        } else {
            // Verificar si ya tiene asignación, sino registrarla
            const [asigCheck] = await connection.execute(
                'SELECT id FROM asignaciones WHERE cartel_id = ? AND profesor_id = ?',
                [cartel.id, profesorId]
            );
            if (asigCheck.length === 0) {
                await connection.execute(
                    'INSERT INTO asignaciones (cartel_id, profesor_id) VALUES (?, ?)',
                    [cartel.id, profesorId]
                );
            }
        }

        // Guardar la evaluación con los 12 criterios ponderados y comentarios opcionales
        const v = resultadoRubrica.valores;
        const comentariosTexto = String(req.body.comentarios || '').trim().slice(0, 2000) || null;
        await connection.execute(
            `INSERT INTO evaluaciones (
                cartel_id, profesor_id,
                r1, r2, r3, r4, r5, r6, r7, r8, r9, r10, r11, r12,
                escala_max, estrellas_ponderadas, puntaje_total, comentarios
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                cartel.id, profesorId,
                v.r1, v.r2, v.r3, v.r4, v.r5, v.r6, v.r7, v.r8, v.r9, v.r10, v.r11, v.r12,
                resultadoRubrica.escala_max,
                resultadoRubrica.estrellas_ponderadas,
                resultadoRubrica.puntaje_total,
                comentariosTexto
            ]
        );

        await connection.commit();
        res.json({ 
            mensaje: `¡Evaluación registrada exitosamente por ${nombreFormateado}!`,
            cartel_id: cartel.id,
            estrellas_ponderadas: resultadoRubrica.estrellas_ponderadas,
            puntaje_total: resultadoRubrica.puntaje_total
        });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (e) {}
        }
        res.status(400).json({ error: err.message });
    } finally {
        if (connection) connection.release();
    }
});

// Escala activa para visualización del Ranking y calificaciones (10 = sobre 10, 100 = sobre 100%)
let escalaRankingGlobal = 10;

app.get('/api/escala-ranking', (req, res) => {
    res.json({ escala: escalaRankingGlobal });
});

app.post('/api/admin/escala-ranking', (req, res) => {
    const nueva = parseInt(req.body && req.body.escala);
    escalaRankingGlobal = (nueva === 100) ? 100 : 10;
    res.json({
        mensaje: `Escala del Ranking actualizada a base ${escalaRankingGlobal}.`,
        escala: escalaRankingGlobal
    });
});

// Ranking general por niveles con participantes, clave, asesores y promedio de estrellas ponderadas
app.get('/api/dashboard/ranking', async (req, res) => {
    try {
        const query = `
            SELECT 
                c.id, c.titulo_cartel, c.clave, c.nombre_equipo, c.participantes, c.nivel, c.carrera, c.archivo_url,
                c.profesor_asesor_id, c.profesores_asesores_ids, c.profesores_asesores_nombres,
                COALESCE(NULLIF(c.profesores_asesores_nombres, ''), (SELECT nombre FROM profesores p WHERE p.id = c.profesor_asesor_id)) as asesor_nombre,
                COUNT(e.id) as num_evaluaciones,
                ROUND(AVG(e.puntaje_total), 2) as promedio_final,
                ROUND(AVG(COALESCE(NULLIF(e.estrellas_ponderadas, 0), e.puntaje_total / 20.0)), 2) as promedio_estrellas
            FROM carteles c
            LEFT JOIN evaluaciones e ON c.id = e.cartel_id
            GROUP BY c.id
            ORDER BY c.nivel ASC, promedio_final DESC
        `;
        const [rows] = await pool.query(query);
        res.setHeader('X-Escala-Ranking', String(escalaRankingGlobal));
        res.json(rows);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Exportar reporte de carteles a Excel (.xlsx) — Exclusivo Panel Admin
app.get('/api/admin/exportar-excel', async (req, res) => {
    try {
        const escalaQuery = parseInt(req.query && req.query.escala);
        const escala = (escalaQuery === 100) ? 100 : (escalaQuery === 10 ? 10 : escalaRankingGlobal);

        const query = `
            SELECT 
                c.id,
                c.clave,
                c.participantes,
                c.titulo_cartel,
                c.nivel,
                COUNT(e.id) AS num_evaluaciones,
                ROUND(AVG(e.puntaje_total), 2) AS promedio_final
            FROM carteles c
            LEFT JOIN evaluaciones e ON c.id = e.cartel_id
            GROUP BY c.id
            ORDER BY c.nivel ASC, promedio_final DESC, c.clave ASC, c.id ASC
        `;
        const [rows] = await pool.query(query);

        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Sistema de Evaluación de Carteles UVM';
        workbook.created = new Date();

        const sheet = workbook.addWorksheet('Carteles y Calificaciones', {
            views: [{ state: 'frozen', ySplit: 1 }]
        });

        sheet.columns = [
            { header: 'Clave del Cartel', key: 'clave', width: 20 },
            { header: 'Integrantes', key: 'integrantes', width: 46 },
            { header: 'Título del Cartel', key: 'titulo_cartel', width: 50 },
            { header: 'Calificación Final', key: 'calificacion_final', width: 22 }
        ];

        // Estilo de encabezados
        const headerRow = sheet.getRow(1);
        headerRow.height = 28;
        headerRow.eachCell((cell) => {
            cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
            cell.fill = {
                type: 'pattern',
                pattern: 'solid',
                fgColor: { argb: 'FFB91C1C' }
            };
            cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
            cell.border = {
                top: { style: 'thin', color: { argb: 'FF991B1B' } },
                left: { style: 'thin', color: { argb: 'FF991B1B' } },
                bottom: { style: 'medium', color: { argb: 'FF7F1D1D' } },
                right: { style: 'thin', color: { argb: 'FF991B1B' } }
            };
        });

        // Llenar filas de carteles
        rows.forEach((r, idx) => {
            const integrantesLimpio = (r.participantes || '')
                .split(',')
                .map(p => p.trim())
                .filter(Boolean)
                .join(', ') || 'Sin integrantes';

            const tieneEvaluaciones = Number(r.num_evaluaciones || 0) > 0 && r.promedio_final !== null && r.promedio_final !== undefined;
            let calificacionValor = 'Sin evaluar';
            if (tieneEvaluaciones) {
                const base100 = parseFloat(r.promedio_final);
                calificacionValor = (escala === 10)
                    ? Math.round((base100 / 10) * 100) / 100
                    : Math.round(base100 * 100) / 100;
            }

            const row = sheet.addRow({
                clave: String(r.clave || 'Sin clave'),
                integrantes: integrantesLimpio,
                titulo_cartel: String(r.titulo_cartel || '').trim(),
                calificacion_final: calificacionValor
            });

            const esPar = idx % 2 === 1;
            const bgColor = esPar ? 'FFF8FAFC' : 'FFFFFFFF';

            row.eachCell((cell, colNumber) => {
                cell.fill = {
                    type: 'pattern',
                    pattern: 'solid',
                    fgColor: { argb: bgColor }
                };
                cell.border = {
                    top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
                    left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
                    bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
                    right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
                };

                if (colNumber === 1) {
                    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF1E293B' } };
                    cell.alignment = { vertical: 'middle', horizontal: 'center' };
                } else if (colNumber === 2 || colNumber === 3) {
                    cell.font = { name: 'Calibri', size: 11, color: { argb: 'FF0F172A' } };
                    cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
                } else if (colNumber === 4) {
                    if (tieneEvaluaciones) {
                        cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF0F172A' } };
                        cell.numFmt = '0.00';
                    } else {
                        cell.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF64748B' } };
                    }
                    cell.alignment = { vertical: 'middle', horizontal: 'center' };
                }
            });
        });

        sheet.autoFilter = 'A1:D1';

        const fechaHoy = new Date().toISOString().slice(0, 10);
        const nombreArchivo = `carteles_calificaciones_uvm_${fechaHoy}.xlsx`;

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${nombreArchivo}"`);
        res.setHeader('Cache-Control', 'no-store');

        const buffer = await workbook.xlsx.writeBuffer();
        res.send(Buffer.from(buffer));
    } catch (err) {
        console.error('Error al exportar Excel:', err);
        res.status(500).json({ error: 'Error al generar el archivo Excel: ' + (err.message || err.code || 'Error de conexión') });
    }
});

// =========================================================================
// GENERACIÓN DE CERTIFICADOS OFICIALES EN PDF (PLANTILLA C3-2026)
// =========================================================================
function dibujarTextoEnriquecidoCentradoPdf(doc, segmentos, { x, y, width, fontSize, lineHeight, color }) {
    // Dividir segmentos en tokens de palabras preservando espacios para salto de línea exacto
    const tokens = [];
    for (const seg of segmentos) {
        const partes = String(seg.text || '').split(/(\s+)/);
        for (const p of partes) {
            if (!p) continue;
            tokens.push({ text: p, font: seg.font, isSpace: /^\s+$/.test(p) });
        }
    }

    const lineas = [];
    let lineaActual = [];
    let anchoActual = 0;

    for (const tok of tokens) {
        if (tok.isSpace && lineaActual.length === 0) continue;
        doc.font(tok.font).fontSize(fontSize);
        const w = doc.widthOfString(tok.text);

        if (!tok.isSpace && lineaActual.length > 0 && anchoActual + w > width) {
            // Quitar espacio final de la línea antes de hacer salto
            while (lineaActual.length > 0 && lineaActual[lineaActual.length - 1].isSpace) {
                const ultimo = lineaActual.pop();
                anchoActual -= ultimo.w;
            }
            lineas.push({ tokens: lineaActual, width: anchoActual });
            lineaActual = [{ ...tok, w }];
            anchoActual = w;
        } else {
            lineaActual.push({ ...tok, w });
            anchoActual += w;
        }
    }
    if (lineaActual.length > 0) {
        while (lineaActual.length > 0 && lineaActual[lineaActual.length - 1].isSpace) {
            const ultimo = lineaActual.pop();
            anchoActual -= ultimo.w;
        }
        if (lineaActual.length > 0) {
            lineas.push({ tokens: lineaActual, width: anchoActual });
        }
    }

    let curY = y;
    for (const linea of lineas) {
        let curX = x + (width - linea.width) / 2;
        for (const tok of linea.tokens) {
            doc.font(tok.font).fontSize(fontSize).fillColor(color)
                .text(tok.text, curX, curY, { lineBreak: false });
            curX += tok.w;
        }
        curY += lineHeight;
    }
    return curY;
}

function dibujarPaginaCertificadoPdf(doc, datos, recursos) {
    const { fLight, fReg, fMed, fBold, fExtra, logoPath } = recursos;
    const W = 612;
    const H = 792;

    const t = String(datos.tipo || '').toUpperCase();
    const esEvaluador = t.includes('EVALUADOR') || t.includes('JUEZ');
    const esAsesor = t.includes('ASESOR');
    const textoPrincipal = (esEvaluador || esAsesor)
        ? (datos.destinatario || datos.tituloProyecto)
        : (datos.tituloProyecto || datos.destinatario);
    const destinatarioTexto = String(textoPrincipal || 'Síntesis de nanoestrellas de ZnO para tratamiento de agua').trim();
    const subtituloReconocimiento = (esEvaluador || esAsesor) ? 'a' : 'al proyecto de investigación';

    const campus = String(datos.campus || 'Campus Puebla').trim();
    const evento = String(datos.evento || '21° Jornada Nacional de Investigación Multidisciplinaria Estudiantil C3-2026').trim();
    const fecha = String(datos.fecha || 'San Andrés Cholula, Puebla a 14 de noviembre 2026.').trim();
    const firmaNombre = String(datos.firma1Nombre || 'Mtro. Javier Quintana Terés').trim();
    const firmaCargo = String(datos.firma1Cargo || 'Rector UVM Campus Puebla').trim();

    const nivelMatch = String(datos.nivel || '').match(/[123]/);
    const numNivel = nivelMatch ? nivelMatch[0] : '';

    let lugarTexto = '';
    if (t.includes('PRIMER') || t === 'PRIMER_LUGAR' || Number(datos.lugarRanking) === 1) {
        lugarTexto = '1° lugar';
    } else if (t.includes('SEGUNDO') || t === 'SEGUNDO_LUGAR' || Number(datos.lugarRanking) === 2) {
        lugarTexto = '2° lugar';
    } else if (t.includes('TERCER') || t === 'TERCER_LUGAR' || Number(datos.lugarRanking) === 3) {
        lugarTexto = '3° lugar';
    }

    // 1. Fondo blanco, bloque gris superior izquierdo y franja roja inferior (exacto PDF oficial)
    doc.rect(0, 0, W, H).fill('#ffffff');
    doc.rect(57.12, 0, 62.4, 147.96).fill('#32363a');
    doc.rect(0, H - 11.88, W, 11.88).fill('#e60000');

    // 2. Logo oficial 21 Foro de Investigación
    if (fs.existsSync(logoPath)) {
        doc.image(logoPath, (W - 166) / 2, 28, { width: 166 });
    }

    // 3. UVM Universidad del Valle de México
    const uvmText = 'UVM ';
    const uniText = 'Universidad del Valle de México';
    doc.font(fExtra).fontSize(17);
    const wUvm = doc.widthOfString(uvmText);
    doc.font(fBold).fontSize(17);
    const wUni = doc.widthOfString(uniText);
    const xUvm = (W - (wUvm + wUni)) / 2;
    doc.font(fExtra).fontSize(17).fillColor('#d90000').text(uvmText, xUvm, 102, { lineBreak: false });
    doc.font(fBold).fontSize(17).fillColor('#1e293b').text(uniText, xUvm + wUvm, 102, { lineBreak: false });

    // 4. Campus, Extiende el presente, Reconocimiento, Subtítulo
    doc.font(fMed).fontSize(13).fillColor('#475569').text(campus, 60, 129, { width: W - 120, align: 'center' });
    doc.font(fReg).fontSize(11).fillColor('#64748b').text('Extiende el presente', 60, 168, { width: W - 120, align: 'center' });
    doc.font(fBold).fontSize(34).fillColor('#1e293b').text('Reconocimiento', 60, 184, { width: W - 120, align: 'center' });
    doc.font(fReg).fontSize(13.5).fillColor('#475569').text(subtituloReconocimiento, 60, 236, { width: W - 120, align: 'center' });

    // 5. Título grande del cartel (auto-escalado y centrado verticalmente en [268..422])
    let tamTitulo = 24;
    if (destinatarioTexto.length > 115) tamTitulo = 17;
    else if (destinatarioTexto.length > 85) tamTitulo = 19.5;
    else if (destinatarioTexto.length > 55) tamTitulo = 21.5;

    doc.font(fBold).fontSize(tamTitulo);
    const altoTitulo = doc.heightOfString(destinatarioTexto, { width: 472, align: 'center', lineGap: 4 });
    const yTitulo = 268 + Math.max(0, (154 - altoTitulo) / 2);
    doc.font(fBold).fontSize(tamTitulo).fillColor('#0f172a').text(destinatarioTexto, 70, yTitulo, {
        width: 472,
        align: 'center',
        lineGap: 4
    });

    // 6. Cuerpo oficial C3-2026 con contraste Light / Bold perfectamente centrado
    const segmentosCuerpo = [];
    if (esEvaluador) {
        segmentosCuerpo.push(
            { text: 'Por su destacada participación como ', font: fLight },
            { text: 'Jurado Evaluador', font: fBold },
            { text: ' en la ', font: fLight },
            { text: evento, font: fBold }
        );
    } else if (esAsesor) {
        segmentosCuerpo.push(
            { text: 'Por su destacada participación como ', font: fLight },
            { text: 'Asesor Académico', font: fBold },
            { text: ' en la ', font: fLight },
            { text: evento, font: fBold }
        );
        if (lugarTexto) {
            segmentosCuerpo.push(
                { text: ' obteniendo el ', font: fLight },
                { text: lugarTexto, font: fBold }
            );
        }
        if (numNivel) {
            segmentosCuerpo.push(
                { text: ' con ', font: fLight },
                { text: `Nivel de Madurez ${numNivel}`, font: fBold }
            );
        }
    } else if (lugarTexto) {
        segmentosCuerpo.push(
            { text: 'En la ', font: fLight },
            { text: evento, font: fBold },
            { text: ' obteniendo el ', font: fLight },
            { text: lugarTexto, font: fBold }
        );
        if (numNivel) {
            segmentosCuerpo.push(
                { text: ' con ', font: fLight },
                { text: `Nivel de Madurez ${numNivel}`, font: fBold }
            );
        }
    } else {
        segmentosCuerpo.push(
            { text: 'Por su destacada participación en la ', font: fLight },
            { text: evento, font: fBold }
        );
        if (numNivel) {
            segmentosCuerpo.push(
                { text: ' con ', font: fLight },
                { text: `Nivel de Madurez ${numNivel}`, font: fBold }
            );
        }
    }

    dibujarTextoEnriquecidoCentradoPdf(doc, segmentosCuerpo, {
        x: 74,
        y: 440,
        width: 464,
        fontSize: 14.5,
        lineHeight: 22.5,
        color: '#1e293b'
    });

    // 7. Fecha y Lema
    doc.font(fMed).fontSize(10.5).fillColor('#475569').text(fecha, 60, 544, { width: W - 120, align: 'center' });
    doc.font(fMed).fontSize(10.5).fillColor('#475569').text('“Por siempre responsable de lo que se ha cultivado”', 60, 572, { width: W - 120, align: 'center' });

    // 8. Firma centrada
    doc.moveTo(196, 656).lineTo(416, 656).lineWidth(1.1).strokeColor('#1e293b').stroke();
    doc.font(fBold).fontSize(10.5).fillColor('#111827').text(firmaNombre, 60, 665, { width: W - 120, align: 'center' });
    doc.font(fReg).fontSize(9.5).fillColor('#475569').text(firmaCargo, 60, 681, { width: W - 120, align: 'center' });

    // 9. Leyenda inferior derecha
    doc.font(fReg).fontSize(8.5).fillColor('#64748b').text('Sin validez oficial, con valor curricular', 60, 726, { width: W - 120, align: 'right' });
}

app.post('/api/admin/certificados/pdf', (req, res) => {
    try {
        const body = req.body || {};
        const lista = Array.isArray(body.certificados) && body.certificados.length > 0
            ? body.certificados
            : (body.certificado ? [body.certificado] : []);

        if (lista.length === 0) {
            return res.status(400).json({ error: 'No se recibieron certificados para generar el PDF.' });
        }

        const fontsDir = path.join(__dirname, 'fonts');
        const recursos = {
            fLight: fs.existsSync(path.join(fontsDir, 'Poppins-Light.ttf')) ? path.join(fontsDir, 'Poppins-Light.ttf') : 'Helvetica',
            fReg: fs.existsSync(path.join(fontsDir, 'Poppins-Regular.ttf')) ? path.join(fontsDir, 'Poppins-Regular.ttf') : 'Helvetica',
            fMed: fs.existsSync(path.join(fontsDir, 'Poppins-Medium.ttf')) ? path.join(fontsDir, 'Poppins-Medium.ttf') : 'Helvetica',
            fBold: fs.existsSync(path.join(fontsDir, 'Poppins-Bold.ttf')) ? path.join(fontsDir, 'Poppins-Bold.ttf') : 'Helvetica-Bold',
            fExtra: fs.existsSync(path.join(fontsDir, 'Poppins-ExtraBold.ttf')) ? path.join(fontsDir, 'Poppins-ExtraBold.ttf') : 'Helvetica-Bold',
            logoPath: path.join(__dirname, 'public', 'logo-foro-21.png')
        };

        const nombreBase = String(body.nombreArchivo || 'certificado_uvm')
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-zA-Z0-9._-]+/g, '_')
            .replace(/^_+|_+$/g, '') || 'certificado_uvm';
        const nombreFinal = nombreBase.toLowerCase().endsWith('.pdf') ? nombreBase : `${nombreBase}.pdf`;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${nombreFinal}"`);
        res.setHeader('Cache-Control', 'no-store');

        const doc = new PDFDocument({
            size: 'LETTER',
            margin: 0,
            autoFirstPage: false,
            info: {
                Title: nombreFinal,
                Author: 'UVM Campus Puebla - Sistema de Carteles'
            }
        });

        doc.pipe(res);

        lista.forEach((item) => {
            doc.addPage({ size: 'LETTER', margin: 0 });
            dibujarPaginaCertificadoPdf(doc, item || {}, recursos);
        });

        doc.end();
    } catch (err) {
        console.error('Error al generar PDF de certificados:', err);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Error al generar el PDF: ' + (err.message || 'Error interno') });
        }
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Servidor listo en http://localhost:${PORT}`);

    // Auto Keep-Alive para Render: evita que la instancia gratuita de Render entre en suspensión tras 15 minutos sin tráfico
    const renderUrl = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
    if (renderUrl && renderUrl.startsWith('http')) {
        setInterval(async () => {
            try {
                await fetch(`${renderUrl}/api/estado-servidor`);
            } catch (e) {}
        }, 10 * 60 * 1000); // Cada 10 minutos
    }
});