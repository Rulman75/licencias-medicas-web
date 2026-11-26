const express = require('express');
const cors = require('cors');
const path = require('path');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const { getConnection, sql } = require('./db');
const {
    JWT_SECRET,
    BCRYPT_ROUNDS,
    invalidateUserCache,
    securityHeadersMiddleware,
    apiRateLimiter,
    checkLoginIpRateLimit,
    recordLoginIpResult,
    registrarAuditoriaAcceso,
    ensureSecuritySchema,
    authenticateJWT,
    requireRoles
} = require('./middleware/authMiddleware');

const app = express();
// Confiar en cabeceras X-Forwarded-For de Nginx Reverse Proxy (DMZ)
app.set('trust proxy', 1);
app.use(securityHeadersMiddleware);
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Servir la aplicación React unificada (Frontend compilado)
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3001;

// Inicializar esquema de seguridad y migración Bcrypt al arrancar
getConnection()
    .then(pool => ensureSecuritySchema(pool))
    .catch(err => console.error('[SEGURIDAD] Error inicializando esquema al arranque:', err.message));

app.get('/api/version', (req, res) => {
    try {
        delete require.cache[require.resolve('./package.json')];
        const pkg = require('./package.json');
        let commit = '';
        let date = '';
        try {
            const { execSync } = require('child_process');
            commit = execSync('git rev-parse --short HEAD', { cwd: __dirname }).toString().trim();
            date = execSync('git log -1 --format=%cd --date=short', { cwd: __dirname }).toString().trim();
        } catch {}
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.json({ status: 'ok', version: pkg.version || '2.8.0', commit, date });
    } catch (e) {
        res.json({ status: 'ok', version: '2.8.0', commit: '', date: '' });
    }
});

// Ruta pública de salud (sin exponer detalles internos de BD)
app.get('/api/health', async (req, res) => {
    try {
        await getConnection();
        res.json({ status: 'ok', message: 'Backend is running and connected to DB.' });
    } catch (error) {
        res.status(500).json({ status: 'error', message: 'DB Connection failed' });
    }
});

// Limitador general de tasa para /api/*
app.use('/api', apiRateLimiter);

// Login endpoint con Bcrypt, bloqueo anti-fuerza bruta y bitácora de auditoría
app.post('/api/auth/login', checkLoginIpRateLimit, async (req, res) => {
    const { username, password } = req.body;
    const uClean = String(username || '').trim();
    const pClean = String(password || '').trim();

    if (!uClean || !pClean) {
        return res.status(400).json({ status: 'error', message: 'Usuario y contraseña son requeridos' });
    }

    try {
        const pool = await getConnection();
        const result = await pool
            .request()
            .input('user', sql.NVarChar, uClean)
            .query(`
                SELECT
                    LTRIM(RTRIM(Usuario)) as Usuario,
                    LTRIM(RTRIM(ISNULL(Clave, ''))) as Clave,
                    LTRIM(RTRIM(ISNULL(PasswordHash, ''))) as PasswordHash,
                    LTRIM(RTRIM(ISNULL(NombreCompleto, ''))) as NombreCompleto,
                    LTRIM(RTRIM(ISNULL(Email, ''))) as Email,
                    LTRIM(RTRIM(ISNULL(Tipo, 'U'))) as Tipo,
                    LTRIM(RTRIM(ISNULL(Unidad, 'cmds'))) as Unidad,
                    ISNULL(Activo, 1) as Activo,
                    ISNULL(DebeCambiarClave, 0) as DebeCambiarClave,
                    ISNULL(IntentosFallidos, 0) as IntentosFallidos,
                    BloqueadoHasta
                FROM Usuarios
                WHERE LOWER(LTRIM(RTRIM(Usuario))) = LOWER(@user)
            `);

        if (!result.recordset || result.recordset.length === 0) {
            recordLoginIpResult(req, false);
            await registrarAuditoriaAcceso(pool, {
                usuario: uClean,
                evento: 'LOGIN_FAIL',
                detalle: 'Usuario no existe',
                req,
                exitoso: false
            });
            return res.status(401).json({ status: 'error', message: 'Credenciales inválidas' });
        }

        const dbUser = result.recordset[0];

        // 1. Verificar si la cuenta está suspendida administrativamente
        if (Number(dbUser.Activo) !== 1) {
            await registrarAuditoriaAcceso(pool, {
                usuario: dbUser.Usuario,
                evento: 'LOGIN_FAIL',
                detalle: 'Intento de acceso en cuenta suspendida',
                req,
                exitoso: false
            });
            return res.status(403).json({
                status: 'error',
                message: 'Su cuenta de usuario se encuentra suspendida. Contacte al Administrador del sistema.'
            });
        }

        // 2. Verificar si la cuenta tiene bloqueo temporal por intentos fallidos
        const now = new Date();
        if (dbUser.BloqueadoHasta) {
            const lockUntil = new Date(dbUser.BloqueadoHasta);
            if (!isNaN(lockUntil.getTime()) && lockUntil > now) {
                const minsLeft = Math.max(1, Math.ceil((lockUntil.getTime() - now.getTime()) / 60000));
                return res.status(429).json({
                    status: 'error',
                    message: `Cuenta bloqueada temporalmente por seguridad tras múltiples intentos fallidos. Intente nuevamente en ${minsLeft} minuto(s) o solicite desbloqueo al Administrador.`
                });
            }
        }

        // 3. Verificar contraseña contra PasswordHash (Bcrypt) o migrar desde Clave legada
        let passwordValida = false;
        if (dbUser.PasswordHash && dbUser.PasswordHash.startsWith('$2')) {
            passwordValida = await bcrypt.compare(pClean, dbUser.PasswordHash);
        }

        // Fallback de coexistencia: si se actualizó en el sistema legado o aún no tenía hash
        if (!passwordValida && dbUser.Clave && dbUser.Clave === pClean) {
            passwordValida = true;
            const newHash = await bcrypt.hash(pClean, BCRYPT_ROUNDS);
            await pool
                .request()
                .input('Hash', sql.NVarChar, newHash)
                .input('User', sql.NVarChar, dbUser.Usuario)
                .query(`UPDATE Usuarios SET PasswordHash = @Hash WHERE LOWER(LTRIM(RTRIM(Usuario))) = LOWER(@User)`);
        }

        if (!passwordValida) {
            recordLoginIpResult(req, false);
            const nuevosIntentos = Number(dbUser.IntentosFallidos || 0) + 1;
            const bloquear = nuevosIntentos >= 5;
            const lockUntilDate = bloquear ? new Date(Date.now() + 15 * 60 * 1000) : null;

            await pool
                .request()
                .input('Intentos', sql.Int, nuevosIntentos)
                .input('BloqueadoHasta', sql.DateTime, lockUntilDate)
                .input('User', sql.NVarChar, dbUser.Usuario)
                .query(`
                    UPDATE Usuarios
                    SET IntentosFallidos = @Intentos,
                        BloqueadoHasta = @BloqueadoHasta
                    WHERE LOWER(LTRIM(RTRIM(Usuario))) = LOWER(@User)
                `);

            await registrarAuditoriaAcceso(pool, {
                usuario: dbUser.Usuario,
                evento: bloquear ? 'LOCKOUT' : 'LOGIN_FAIL',
                detalle: bloquear
                    ? `Cuenta bloqueada por 15 minutos tras ${nuevosIntentos} intentos fallidos`
                    : `Contraseña incorrecta (intento ${nuevosIntentos} de 5)`,
                req,
                exitoso: false
            });

            if (bloquear) {
                return res.status(429).json({
                    status: 'error',
                    message: 'Ha superado los 5 intentos fallidos. Su cuenta ha sido bloqueada preventivamente por 15 minutos.'
                });
            }

            return res.status(401).json({ status: 'error', message: 'Credenciales inválidas' });
        }

        // 4. Login exitoso: limpiar contador de fallos y registrar UltimoAcceso
        recordLoginIpResult(req, true);
        await pool
            .request()
            .input('User', sql.NVarChar, dbUser.Usuario)
            .query(`
                UPDATE Usuarios
                SET IntentosFallidos = 0,
                    BloqueadoHasta = NULL,
                    UltimoAcceso = GETDATE()
                WHERE LOWER(LTRIM(RTRIM(Usuario))) = LOWER(@User)
            `);

        invalidateUserCache(dbUser.Usuario);

        const userPayload = {
            Usuario: dbUser.Usuario,
            NombreCompleto: dbUser.NombreCompleto || dbUser.Usuario,
            Email: dbUser.Email || '',
            Tipo: dbUser.Tipo,
            Unidad: dbUser.Unidad,
            DebeCambiarClave: Number(dbUser.DebeCambiarClave) === 1
        };

        const token = jwt.sign(
            {
                username: userPayload.Usuario,
                nombreCompleto: userPayload.NombreCompleto,
                tipo: userPayload.Tipo,
                unidad: userPayload.Unidad,
                debeCambiarClave: userPayload.DebeCambiarClave
            },
            JWT_SECRET,
            { expiresIn: '8h' }
        );

        await registrarAuditoriaAcceso(pool, {
            usuario: dbUser.Usuario,
            evento: 'LOGIN_OK',
            detalle: `Inicio de sesión exitoso (Rol: ${dbUser.Tipo}, Unidad: ${dbUser.Unidad})`,
            req,
            exitoso: true
        });

        res.json({ status: 'ok', token, user: userPayload });
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ status: 'error', message: 'Error interno del servidor' });
    }
});

// ============================================================================
// PROTECCIÓN GLOBAL JWT PARA TODAS LAS RUTAS /api/* A PARTIR DE ESTE PUNTO
// ============================================================================
app.use('/api', authenticateJWT);

// Obtener estado actual de la sesión del usuario
app.get('/api/auth/me', (req, res) => {
    res.json({
        status: 'ok',
        user: req.user
    });
});

// Cambio de contraseña por el propio usuario en sesión
app.post('/api/auth/change-password', async (req, res) => {
    try {
        const { passwordActual, passwordNueva } = req.body;
        const pActual = String(passwordActual || '').trim();
        const pNueva = String(passwordNueva || '').trim();

        if (!pActual || !pNueva) {
            return res.status(400).json({ status: 'error', message: 'Debe ingresar su contraseña actual y la nueva contraseña.' });
        }
        if (pNueva.length < 6) {
            return res.status(400).json({ status: 'error', message: 'La nueva contraseña debe tener al menos 6 caracteres.' });
        }
        if (pActual === pNueva) {
            return res.status(400).json({ status: 'error', message: 'La nueva contraseña debe ser diferente a la actual.' });
        }

        const pool = await getConnection();
        const dbRes = await pool
            .request()
            .input('u', sql.NVarChar, req.user.username)
            .query(`
                SELECT
                    LTRIM(RTRIM(Usuario)) AS Usuario,
                    LTRIM(RTRIM(ISNULL(Clave, ''))) AS Clave,
                    LTRIM(RTRIM(ISNULL(PasswordHash, ''))) AS PasswordHash
                FROM Usuarios
                WHERE LOWER(LTRIM(RTRIM(Usuario))) = LOWER(@u)
            `);

        if (!dbRes.recordset || dbRes.recordset.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Usuario no encontrado.' });
        }

        const uRow = dbRes.recordset[0];
        let actualOk = false;
        if (uRow.PasswordHash && uRow.PasswordHash.startsWith('$2')) {
            actualOk = await bcrypt.compare(pActual, uRow.PasswordHash);
        }
        if (!actualOk && uRow.Clave && uRow.Clave === pActual) {
            actualOk = true;
        }

        if (!actualOk) {
            await registrarAuditoriaAcceso(pool, {
                usuario: req.user.username,
                evento: 'PASSWORD_CHANGE_FAIL',
                detalle: 'Intento de cambio de contraseña con clave actual incorrecta',
                req,
                exitoso: false
            });
            return res.status(401).json({ status: 'error', message: 'La contraseña actual ingresada no es correcta.' });
        }

        const nuevoHash = await bcrypt.hash(pNueva, BCRYPT_ROUNDS);
        const claveLegada = pNueva.slice(0, 10);

        await pool
            .request()
            .input('Clave', sql.NVarChar, claveLegada)
            .input('PasswordHash', sql.NVarChar, nuevoHash)
            .input('User', sql.NVarChar, uRow.Usuario)
            .query(`
                UPDATE Usuarios
                SET Clave = @Clave,
                    PasswordHash = @PasswordHash,
                    DebeCambiarClave = 0,
                    UltimoCambioClave = GETDATE()
                WHERE LOWER(LTRIM(RTRIM(Usuario))) = LOWER(@User)
            `);

        invalidateUserCache(uRow.Usuario);
        await registrarAuditoriaAcceso(pool, {
            usuario: uRow.Usuario,
            evento: 'PASSWORD_CHANGE',
            detalle: 'El usuario actualizó su contraseña personal',
            req,
            exitoso: true
        });

        // Emitir un nuevo JWT con debeCambiarClave: false para actualizar localStorage del cliente y evitar loop
        const refreshedToken = jwt.sign(
            {
                username: uRow.Usuario,
                nombreCompleto: req.user.nombreCompleto || uRow.Usuario,
                tipo: req.user.tipo || 'U',
                unidad: req.user.unidad || 'cmds',
                debeCambiarClave: false
            },
            JWT_SECRET,
            { expiresIn: '8h' }
        );

        res.json({
            status: 'ok',
            token: refreshedToken,
            message: 'Su contraseña ha sido actualizada exitosamente.'
        });
    } catch (err) {
        console.error('Error en POST /api/auth/change-password:', err);
        res.status(500).json({ status: 'error', message: 'Error al cambiar la contraseña.' });
    }
});

// Rutas de Administración de Usuarios y Seguridad (Solo Administradores 'A')
app.use('/api/usuarios', async (req, res, next) => {
    try {
        req.db = await getConnection();
        next();
    } catch (e) {
        res.status(500).json({ error: 'DB connection error' });
    }
}, require('./routes/usuarios'));

// Inject pool for reposo routes (Permitido para 'A', 'G', 'M')
app.use('/api/reposo', requireRoles('A', 'G', 'M'), async (req, res, next) => {
    try {
        req.db = await getConnection();
        next();
    } catch (e) {
        res.status(500).json({ error: 'DB connection error' });
    }
}, require('./routes/reposo'));

// Inject pool for mantencion routes (Solo Administradores 'A' y Prevención 'M')
app.use('/api/mantencion', requireRoles('A', 'M'), async (req, res, next) => {
    try {
        req.db = await getConnection();
        next();
    } catch (e) {
        res.status(500).json({ error: 'DB connection error' });
    }
}, require('./routes/mantencion'));

// Inject pool for pagos-masivos routes (Solo Administradores 'A')
app.use('/api/pagos-masivos', requireRoles('A'), async (req, res, next) => {
    try {
        req.db = await getConnection();
        next();
    } catch (e) {
        res.status(500).json({ error: 'DB connection error' });
    }
}, require('./routes/pagosMasivos'));

// Inject pool for informes routes
app.use('/api/informes', async (req, res, next) => {
    try {
        req.db = await getConnection();
        next();
    } catch (e) {
        res.status(500).json({ error: 'DB connection error' });
    }
}, require('./routes/informes'));

// Inject pool for remuneraciones routes (Solo Administradores 'A')
app.use('/api/remuneraciones', requireRoles('A'), async (req, res, next) => {
    try {
        req.db = await getConnection();
        next();
    } catch (e) {
        res.status(500).json({ error: 'DB connection error' });
    }
}, require('./routes/remuneraciones'));

// Dashboard stats endpoint

app.get('/api/dashboard/inicio-stats', async (req, res) => {
    try {
        const pool = await getConnection();
        const year = req.query.year ? parseInt(req.query.year, 10) : null;
        const yearFilter = year ? ' AND YEAR(L.Desde) = @Year ' : '';

        const makeReq = () => {
            const r = pool.request();
            if (year) r.input('Year', sql.Int, year);
            return r;
        };

        const montoBaseExpr = `CASE WHEN ISNULL(L.PagoEstimado, 0) > 0 THEN ISNULL(L.PagoEstimado, 0) ELSE ISNULL(L.MontoDesc, 0) END`;
        const esSaldadaSaludInicioExpr = `
            CASE
                WHEN ISNULL(DP.CantAporte, 0) = 0 AND ISNULL(DP.CantSubsidio, 0) = 0 AND ISNULL(DP.CantDescuento, 0) > 0 AND ISNULL(DP.CantDevolucion, 0) = 0 THEN 1
                WHEN (ISNULL(S.Descripcion, '') LIKE '%FONASA%' OR F.UltimaPrev = 41) THEN
                    CASE
                        WHEN ISNULL(L.NumDias, 0) <= 3 AND ISNULL(DP.CantAporte, 0) > 0 THEN 1
                        WHEN ISNULL(L.NumDias, 0) > 3 AND ISNULL(DP.CantAporte, 0) > 0 AND ISNULL(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
                ELSE
                    CASE
                        WHEN ISNULL(DP.CantAporte, 0) > 0 OR ISNULL(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
            END
        `;

        const dpJoin = `
            LEFT JOIN (
                SELECT 
                    NumeroLicencia,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) NOT IN ('Descuento', 'Devolucion') THEN COALESCE(Monto, 0) ELSE 0 END) as SumaMonto,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Aporte' AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantAporte,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) NOT IN ('Aporte', 'Descuento', 'Devolucion') AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantSubsidio,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Descuento' AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDescuento,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Devolucion' AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDevolucion
                FROM LIC_DETALLE_PAGO_ACTUAL
                GROUP BY NumeroLicencia
            ) DP ON L.NumeroLicencia = DP.NumeroLicencia
        `;

        // 1. KPIs Generales, Sectoriales y Financieros
        const pKpis = makeReq().query(`
            SELECT 
                COUNT(*) as TotalRegistros,
                COUNT(DISTINCT L.RutFuncionario) as TotalFuncionarios,
                SUM(CAST(ISNULL(L.NumDias, 0) AS BIGINT)) as TotalDias,
                SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP') THEN 1 ELSE 0 END) as Convenio,
                SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) = 'Pago Directo' THEN 1 ELSE 0 END) as PagoDirecto,
                SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) IN ('ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra') THEN 1 ELSE 0 END) as Reposo,
                SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 1 THEN 1 ELSE 0 END) as Rechazadas,
                SUM(CASE WHEN ISNULL(L.regularizado, 0) = 1 THEN 1 ELSE 0 END) as Reducidas,
                SUM(CASE WHEN ISNULL(L.Maternal, 0) = 1 THEN 1 ELSE 0 END) as Maternales,
                SUM(CASE WHEN F.CodUnidad < 600 THEN 1 ELSE 0 END) as SectorEducacion,
                SUM(CASE WHEN F.CodUnidad >= 600 THEN 1 ELSE 0 END) as SectorSalud,
                SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') THEN (${montoBaseExpr}) ELSE 0 END AS BIGINT)) as TotalEstimado,
                SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP') THEN (${montoBaseExpr}) ELSE 0 END AS BIGINT)) as EstimadoConvenio,
                SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) IN ('ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra') THEN (${montoBaseExpr}) ELSE 0 END AS BIGINT)) as EstimadoReposo,
                SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') THEN COALESCE(DP.SumaMonto, 0) ELSE 0 END AS BIGINT)) as TotalPagado,
                SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP') THEN COALESCE(DP.SumaMonto, 0) ELSE 0 END AS BIGINT)) as PagadoConvenio,
                SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) IN ('ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra') THEN COALESCE(DP.SumaMonto, 0) ELSE 0 END AS BIGINT)) as PagadoReposo,
                SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') AND ISNULL(L.Rechazo, 0) = 0 AND (${esSaldadaSaludInicioExpr}) = 1 THEN 1 ELSE 0 END) as LicenciasPagadas,
                SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') AND ISNULL(L.Rechazo, 0) = 0 AND (${esSaldadaSaludInicioExpr}) = 0 THEN 1 ELSE 0 END) as LicenciasPendientesPago
            FROM LIC_LICENCIA_ACTUAL L
            LEFT JOIN LIC_FUNCIONARIO F ON L.RutFuncionario = F.Rut
            LEFT JOIN LIC_SALUD S ON F.UltimaPrev = S.CodSalud
            ${dpJoin}
            WHERE RTRIM(ISNULL(L.PagoDirecto, '')) <> 'Nula' ${yearFilter}
        `);

        // 2. Estado de Cheques en DETALLE_CHEQUES
        const pCheques = pool.request().query(`
            SELECT
                COUNT(*) as TotalCheques,
                SUM(CASE WHEN RTRIM(ISNULL(estado, '')) = 'Abierto' THEN 1 ELSE 0 END) as ChequesAbiertos,
                SUM(CASE WHEN RTRIM(ISNULL(estado, '')) = 'Cerrado' THEN 1 ELSE 0 END) as ChequesCerrados,
                SUM(CASE WHEN RTRIM(ISNULL(estado, '')) = 'Abierto' THEN CAST(ISNULL(monto, 0) - ISNULL(saldo, 0) AS BIGINT) ELSE 0 END) as SaldoPorCuadrar
            FROM DETALLE_CHEQUES
        `);

        // 3. Evolución (Mensual si hay año seleccionado, Anual 2020-Actual si es Histórico)
        const pEvolucion = year
            ? makeReq().query(`
                SELECT
                    MONTH(L.Desde) as PeriodoNum,
                    SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP') THEN 1 ELSE 0 END) as Convenio,
                    SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) = 'Pago Directo' THEN 1 ELSE 0 END) as PagoDirecto,
                    SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) IN ('ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra') THEN 1 ELSE 0 END) as Reposo,
                    COUNT(*) as Total,
                    SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') THEN (${montoBaseExpr}) ELSE 0 END AS BIGINT)) as Estimado,
                    SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') THEN COALESCE(DP.SumaMonto, 0) ELSE 0 END AS BIGINT)) as Pagado
                FROM LIC_LICENCIA_ACTUAL L
                ${dpJoin}
                WHERE RTRIM(ISNULL(L.PagoDirecto, '')) <> 'Nula' AND YEAR(L.Desde) = @Year
                GROUP BY MONTH(L.Desde)
                ORDER BY MONTH(L.Desde) ASC
            `)
            : pool.request().query(`
                SELECT
                    YEAR(L.Desde) as PeriodoNum,
                    SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP') THEN 1 ELSE 0 END) as Convenio,
                    SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) = 'Pago Directo' THEN 1 ELSE 0 END) as PagoDirecto,
                    SUM(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) IN ('ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra') THEN 1 ELSE 0 END) as Reposo,
                    COUNT(*) as Total,
                    SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') THEN (${montoBaseExpr}) ELSE 0 END AS BIGINT)) as Estimado,
                    SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') THEN COALESCE(DP.SumaMonto, 0) ELSE 0 END AS BIGINT)) as Pagado
                FROM LIC_LICENCIA_ACTUAL L
                ${dpJoin}
                WHERE RTRIM(ISNULL(L.PagoDirecto, '')) <> 'Nula'
                  AND YEAR(L.Desde) >= 2020 AND YEAR(L.Desde) <= YEAR(GETDATE())
                GROUP BY YEAR(L.Desde)
                ORDER BY YEAR(L.Desde) ASC
            `);

        // 4. Top 8 Instituciones de Salud / Isapres
        const pTopSalud = makeReq().query(`
            SELECT TOP 8
                RTRIM(ISNULL(S.Descripcion, 'SIN INFORMACIÓN')) as Institucion,
                COUNT(*) as Cantidad,
                SUM(CAST(ISNULL(L.NumDias, 0) AS BIGINT)) as Dias,
                SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') THEN (${montoBaseExpr}) ELSE 0 END AS BIGINT)) as Estimado,
                SUM(CAST(CASE WHEN RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'PPP') THEN COALESCE(DP.SumaMonto, 0) ELSE 0 END AS BIGINT)) as Pagado
            FROM LIC_LICENCIA_ACTUAL L
            INNER JOIN LIC_FUNCIONARIO F ON L.RutFuncionario = F.Rut
            INNER JOIN LIC_SALUD S ON F.UltimaPrev = S.CodSalud
            ${dpJoin}
            WHERE RTRIM(ISNULL(L.PagoDirecto, '')) <> 'Nula' ${yearFilter}
            GROUP BY RTRIM(ISNULL(S.Descripcion, 'SIN INFORMACIÓN'))
            ORDER BY COUNT(*) DESC
        `);

        // 5. Top 10 Establecimientos / Unidades con mayor volumen de licencias
        const pTopEstablecimientos = makeReq().query(`
            SELECT TOP 10
                F.CodUnidad,
                RTRIM(ISNULL(E.Descripcion, 'UNIDAD ' + CAST(F.CodUnidad AS VARCHAR))) as Establecimiento,
                COUNT(*) as Cantidad,
                COUNT(DISTINCT L.RutFuncionario) as Funcionarios,
                SUM(CAST(ISNULL(L.NumDias, 0) AS BIGINT)) as Dias
            FROM LIC_LICENCIA_ACTUAL L
            INNER JOIN LIC_FUNCIONARIO F ON L.RutFuncionario = F.Rut
            LEFT JOIN LIC_ESTABLECIMIENTO E ON F.CodUnidad = E.CodUnidad
            WHERE RTRIM(ISNULL(L.PagoDirecto, '')) <> 'Nula'
              AND F.CodUnidad IS NOT NULL ${yearFilter}
            GROUP BY F.CodUnidad, RTRIM(ISNULL(E.Descripcion, 'UNIDAD ' + CAST(F.CodUnidad AS VARCHAR)))
            ORDER BY COUNT(*) DESC
        `);

        // 6. Últimas 10 Licencias Recepcionadas
        const pRecientes = makeReq().query(`
            SELECT TOP 10
                RTRIM(L.NumeroLicencia) as NumeroLicencia,
                RTRIM(L.RutFuncionario) as Rut,
                RTRIM(ISNULL(F.DV, ISNULL(L.dv, ''))) as DV,
                RTRIM(ISNULL(F.Nombre, '')) + ' ' + RTRIM(ISNULL(F.Paterno, '')) + ' ' + RTRIM(ISNULL(F.Materno, '')) as Funcionario,
                ISNULL(F.CodUnidad, 0) as CodUnidad,
                RTRIM(ISNULL(E.Descripcion, '')) as Establecimiento,
                RTRIM(ISNULL(S.Descripcion, '')) as Salud,
                CONVERT(varchar, L.Desde, 23) as Desde,
                CONVERT(varchar, L.Hasta, 23) as Hasta,
                CONVERT(varchar, L.Recepcion, 23) as Recepcion,
                ISNULL(L.NumDias, 0) as NumDias,
                RTRIM(ISNULL(L.PagoDirecto, 'Normal')) as Modalidad,
                ISNULL(L.Rechazo, 0) as Rechazo,
                ISNULL(L.regularizado, 0) as Reducida,
                ISNULL(L.Maternal, 0) as Maternal,
                (${montoBaseExpr}) as PagoEstimado,
                COALESCE(DP.SumaMonto, 0) as TotalPagado
            FROM LIC_LICENCIA_ACTUAL L
            LEFT JOIN LIC_FUNCIONARIO F ON L.RutFuncionario = F.Rut
            LEFT JOIN LIC_ESTABLECIMIENTO E ON F.CodUnidad = E.CodUnidad
            LEFT JOIN LIC_SALUD S ON F.UltimaPrev = S.CodSalud
            ${dpJoin}
            WHERE RTRIM(ISNULL(L.PagoDirecto, '')) <> 'Nula' ${yearFilter}
            ORDER BY L.Recepcion DESC, L.Desde DESC
        `);

        const [resKpis, resCheques, resEvolucion, resTopSalud, resTopEst, resRecientes] = await Promise.all([
            pKpis, pCheques, pEvolucion, pTopSalud, pTopEstablecimientos, pRecientes
        ]);

        const mesesNombres = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
        let evolucionFormateada = [];
        if (year) {
            const mapaMes = {};
            for (const row of resEvolucion.recordset) {
                mapaMes[row.PeriodoNum] = row;
            }
            for (let m = 1; m <= 12; m++) {
                const r = mapaMes[m] || {};
                evolucionFormateada.push({
                    periodo: mesesNombres[m - 1],
                    Convenio: Number(r.Convenio || 0),
                    PagoDirecto: Number(r.PagoDirecto || 0),
                    Reposo: Number(r.Reposo || 0),
                    Total: Number(r.Total || 0),
                    Estimado: Number(r.Estimado || 0),
                    Pagado: Number(r.Pagado || 0)
                });
            }
        } else {
            evolucionFormateada = resEvolucion.recordset.map(r => ({
                periodo: String(r.PeriodoNum),
                Convenio: Number(r.Convenio || 0),
                PagoDirecto: Number(r.PagoDirecto || 0),
                Reposo: Number(r.Reposo || 0),
                Total: Number(r.Total || 0),
                Estimado: Number(r.Estimado || 0),
                Pagado: Number(r.Pagado || 0)
            }));
        }

        const kpisRow = resKpis.recordset[0] || {};
        const chequesRow = resCheques.recordset[0] || {};

        res.json({
            status: 'ok',
            data: {
                Convenio: Number(kpisRow.Convenio || 0),
                PagoDirecto: Number(kpisRow.PagoDirecto || 0),
                Reposo: Number(kpisRow.Reposo || 0),
                TotalRegistros: Number(kpisRow.TotalRegistros || 0),
                TotalFuncionarios: Number(kpisRow.TotalFuncionarios || 0),
                TotalDias: Number(kpisRow.TotalDias || 0),
                Rechazadas: Number(kpisRow.Rechazadas || 0),
                Reducidas: Number(kpisRow.Reducidas || 0),
                Maternales: Number(kpisRow.Maternales || 0),
                SectorEducacion: Number(kpisRow.SectorEducacion || 0),
                SectorSalud: Number(kpisRow.SectorSalud || 0),
                TotalEstimado: Number(kpisRow.TotalEstimado || 0),
                EstimadoConvenio: Number(kpisRow.EstimadoConvenio || 0),
                EstimadoReposo: Number(kpisRow.EstimadoReposo || 0),
                TotalPagado: Number(kpisRow.TotalPagado || 0),
                PagadoConvenio: Number(kpisRow.PagadoConvenio || 0),
                PagadoReposo: Number(kpisRow.PagadoReposo || 0),
                LicenciasPagadas: Number(kpisRow.LicenciasPagadas || 0),
                LicenciasPendientesPago: Number(kpisRow.LicenciasPendientesPago || 0),
                cheques: {
                    TotalCheques: Number(chequesRow.TotalCheques || 0),
                    ChequesAbiertos: Number(chequesRow.ChequesAbiertos || 0),
                    ChequesCerrados: Number(chequesRow.ChequesCerrados || 0),
                    SaldoPorCuadrar: Number(chequesRow.SaldoPorCuadrar || 0)
                },
                evolucion: evolucionFormateada,
                topSalud: resTopSalud.recordset,
                topEstablecimientos: resTopEst.recordset,
                recientes: resRecientes.recordset
            }
        });
    } catch (err) {
        console.error('Inicio Stats error:', err);
        res.status(500).json({ status: 'error', message: 'Error obteniendo estadisticas de inicio' });
    }
});

// Dashboard Control Mensual de Licencias con Convenio (Pago Estimado, Recibido, Falta por Cobrar, % Pago y Detalle)
app.get('/api/dashboard/convenio-mensual', async (req, res) => {
    try {
        const pool = await getConnection();
        const rawYear = String(req.query.year || '').trim().toLowerCase();
        const isHistorico = rawYear === '' || rawYear === 'historico' || rawYear === 'todos';
        const year = isHistorico ? 'historico' : (parseInt(rawYear, 10) || new Date().getFullYear());
        const criterio = req.query.criterio === 'recepcion' ? 'L.Recepcion' : 'L.Desde';
        const sector = String(req.query.sector || '').toLowerCase();

        let sectorFilter = '';
        if (sector === 'educacion') sectorFilter = ' AND F.CodUnidad < 600 ';
        else if (sector === 'salud') sectorFilter = ' AND F.CodUnidad >= 600 ';

        let yearWhere = '';
        const reqDb = pool.request();
        if (!isHistorico) {
            reqDb.input('Year', sql.Int, year);
            yearWhere = ` AND YEAR(${criterio}) = @Year `;
        }

        const montoBase = `CASE WHEN COALESCE(L.PagoEstimado, 0) > 0 THEN COALESCE(L.PagoEstimado, 0) ELSE COALESCE(L.MontoDesc, 0) END`;
        const esSaldadaSalud = `
            CASE
                WHEN ISNULL(L.Rechazo, 0) = 1 THEN 0
                WHEN COALESCE(DP.MontoSalud, 0) = 0 AND COALESCE(DP.CantDevolucion, 0) = 0 AND COALESCE(DP.MontoDescuentoBruto, 0) > 0 THEN 1
                WHEN (ISNULL(S.Descripcion, '') LIKE '%FONASA%' OR F.UltimaPrev = 41) THEN
                    CASE
                        WHEN COALESCE(L.NumDias, 0) <= 3 AND COALESCE(DP.CantAporte, 0) > 0 THEN 1
                        WHEN COALESCE(L.NumDias, 0) > 3 AND COALESCE(DP.CantAporte, 0) > 0 AND COALESCE(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
                ELSE
                    CASE
                        WHEN COALESCE(DP.CantAporte, 0) > 0 OR COALESCE(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
            END
        `;
        const montoDescEfectivo = `CASE WHEN ISNULL(L.Rechazo, 0) = 1 AND COALESCE(DP.CantDevolucion, 0) = 0 AND COALESCE(DP.MontoSalud, 0) = 0 THEN COALESCE(DP.MontoDescuentoBruto, 0) ELSE 0 END`;
        const montoDescNoRech = `
            CASE
                WHEN ISNULL(L.Rechazo, 0) = 0 AND COALESCE(DP.CantDevolucion, 0) = 0 AND COALESCE(DP.MontoDescuentoBruto, 0) > 0
                     AND (COALESCE(DP.MontoSalud, 0) = 0 OR ISNULL(L.regularizado, 0) = 1)
                THEN COALESCE(DP.MontoDescuentoBruto, 0)
                ELSE 0
            END
        `;
        const montoRecibidoNoRech = `(COALESCE(DP.MontoSalud, 0) + (${montoDescNoRech}))`;

        const result = await reqDb.query(`
                SELECT
                    ISNULL(MONTH(${criterio}), 0) as Mes,
                    COUNT(*) as TotalLicencias,
                    COUNT(DISTINCT L.RutFuncionario) as TotalFuncionarios,
                    SUM(COALESCE(L.NumDias, 0)) as TotalDias,
                    SUM(COALESCE(L.DiasAutorizados, 0)) as TotalDiasAut,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${esSaldadaSalud}) = 1 THEN 1 ELSE 0 END) as LicenciasPagadas,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${esSaldadaSalud}) = 0 AND (${montoRecibidoNoRech}) = 0 THEN 1 ELSE 0 END) as LicenciasSinPago,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${esSaldadaSalud}) = 0 AND (${montoRecibidoNoRech}) > 0 THEN 1 ELSE 0 END) as LicenciasPagoParcialSalud,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${esSaldadaSalud}) = 0 THEN 1 ELSE 0 END) as LicenciasPorCobrarSalud,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) > (${montoBase}) THEN 1 ELSE 0 END) as LicenciasSobrepago,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 1 THEN 1 ELSE 0 END) as LicenciasRechazadas,
                    SUM(CASE WHEN RTRIM(ISNULL(L.Estado, '')) = 'AUT_PAGO_SALUD' THEN 1 ELSE 0 END) as AutorizadasPorPagoSaludCant,
                    SUM(CASE WHEN RTRIM(ISNULL(L.Estado, '')) = 'AUT_PAGO_SALUD' THEN 1 ELSE 0 END) as FalsosRechazosPagadosCant,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND ISNULL(L.regularizado, 0) = 0 AND COALESCE(DP.MontoSalud, 0) > 0 AND COALESCE(DP.MontoDescuentoBruto, 0) > 0 AND COALESCE(DP.CantDevolucion, 0) = 0 THEN 1 ELSE 0 END) as FalsosRechazosDobleCobroCant,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoDescNoRech}) > 0 THEN 1 ELSE 0 END) as NoRechConDescuentoCant,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 1 AND (L.Observacion_Compin LIKE '%Autorizada%' OR L.Observacion_Compin LIKE '%Ampliada%') THEN 1 ELSE 0 END) as FalsosRechazosCompinCant,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 1 AND (${montoDescEfectivo}) > 0 AND (${montoDescEfectivo}) >= (${montoBase}) THEN 1 ELSE 0 END) as RechazadasRecuperadasDescCant,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 1 AND ((${montoDescEfectivo}) = 0 OR (${montoBase}) > (${montoDescEfectivo})) AND RTRIM(ISNULL(F.vigencia, '')) = 'S' THEN 1 ELSE 0 END) as RechazadasRecuperablesCant,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 1 AND ((${montoDescEfectivo}) = 0 OR (${montoBase}) > (${montoDescEfectivo})) AND RTRIM(ISNULL(F.vigencia, '')) <> 'S' THEN 1 ELSE 0 END) as RechazadasIncobrablesCant,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 1 AND (${montoDescEfectivo}) > 0 AND (${montoDescEfectivo}) >= (${montoBase}) THEN 1 ELSE 0 END) as RechazadasRecuperadasCant,
                    SUM(CASE WHEN ISNULL(L.regularizado, 0) = 1 THEN 1 ELSE 0 END) as LicenciasReducidas,
                    SUM(COALESCE(DP.DiasSubsidio, 0)) as DiasSubsidio,
                    SUM(COALESCE(DP.DiasAporte, 0)) as DiasAporte,
                    SUM(CASE WHEN COALESCE(DP.CantDevolucion, 0) = 0 THEN COALESCE(DP.DiasDescuento, 0) ELSE 0 END) as DiasDescuento,
                    SUM(CAST(${montoBase} AS BIGINT)) as TotalEstimado,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 THEN (${montoBase}) ELSE 0 END AS BIGINT)) as EstimadoNoRechazado,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 THEN (${montoRecibidoNoRech}) ELSE COALESCE(DP.MontoSalud, 0) END AS BIGINT)) as TotalPagado,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 THEN (${montoRecibidoNoRech}) ELSE 0 END AS BIGINT)) as PagadoNoRechazado,
                    SUM(CAST(COALESCE(DP.MontoSubsidio, 0) AS BIGINT)) as PagadoSubsidio,
                    SUM(CAST(COALESCE(DP.MontoAporte, 0) AS BIGINT)) as PagadoAporte,
                    SUM(CAST(COALESCE(DP.MontoSalud, 0) AS BIGINT)) as PagadoSaludTotal,
                    SUM(CAST(${montoDescNoRech} AS BIGINT)) as PagadoDescuentoNoRech,
                    SUM(CAST(${montoDescEfectivo} AS BIGINT)) as PagadoDescuentoFunc,
                    SUM(CAST(
                        CASE 
                            WHEN ISNULL(L.Rechazo, 0) = 0 AND (${esSaldadaSalud}) = 0 AND (${montoBase}) > (${montoRecibidoNoRech})
                            THEN (${montoBase}) - (${montoRecibidoNoRech})
                            ELSE 0
                        END AS BIGINT
                    )) as FaltaPorCobrar,
                    SUM(CAST(
                        CASE 
                            WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) > (${montoBase})
                            THEN (${montoRecibidoNoRech}) - (${montoBase})
                            ELSE 0
                        END AS BIGINT
                    )) as ExcedenteSobreEstimado,
                    SUM(CAST(
                        CASE
                            WHEN ISNULL(L.Rechazo, 0) = 1 THEN (${montoBase})
                            ELSE 0
                        END AS BIGINT
                    )) as MontoRechazado,
                    SUM(CAST(
                        CASE
                            WHEN ISNULL(L.Rechazo, 0) = 1 AND (${montoBase}) > (${montoDescEfectivo}) AND RTRIM(ISNULL(F.vigencia, '')) = 'S'
                            THEN (${montoBase}) - (${montoDescEfectivo})
                            ELSE 0
                        END AS BIGINT
                    )) as MontoRechazadoRecuperable,
                    SUM(CAST(
                        CASE
                            WHEN ISNULL(L.Rechazo, 0) = 1 AND (${montoBase}) > (${montoDescEfectivo}) AND RTRIM(ISNULL(F.vigencia, '')) <> 'S'
                            THEN (${montoBase}) - (${montoDescEfectivo})
                            ELSE 0
                        END AS BIGINT
                    )) as MontoRechazadoIncobrable,
                    SUM(CAST(${montoDescEfectivo} AS BIGINT)) as MontoRechazadoRecuperado,
                    SUM(CAST(
                        CASE
                            WHEN RTRIM(ISNULL(L.Estado, '')) = 'AUT_PAGO_SALUD' THEN COALESCE(DP.MontoSalud, 0)
                            ELSE 0
                        END AS BIGINT
                    )) as MontoAutorizadasPorPagoSalud,
                    SUM(CAST(
                        CASE
                            WHEN RTRIM(ISNULL(L.Estado, '')) = 'AUT_PAGO_SALUD' THEN COALESCE(DP.MontoSalud, 0)
                            ELSE 0
                        END AS BIGINT
                    )) as MontoFalsoRechazoSalud,
                    SUM(CAST(${montoDescEfectivo} AS BIGINT)) as MontoRechazadoDescuentoFunc,
                    -- Métricas de Auditoría y Cuadratura Matemática Exacta (No Rechazadas)
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 THEN 1 ELSE 0 END) as LicenciasNoRechazadasCant,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) > (${montoBase}) THEN 1 ELSE 0 END) as MayorCant,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) > (${montoBase}) THEN (${montoBase}) ELSE 0 END AS BIGINT)) as MayorEstimado,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) > (${montoBase}) THEN (${montoRecibidoNoRech}) ELSE 0 END AS BIGINT)) as MayorRecibido,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) > (${montoBase}) THEN (${montoRecibidoNoRech}) - (${montoBase}) ELSE 0 END AS BIGINT)) as MayorDeltaMas,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) = (${montoBase}) THEN 1 ELSE 0 END) as ExactaCant,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) = (${montoBase}) THEN (${montoBase}) ELSE 0 END AS BIGINT)) as ExactaEstimado,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) = (${montoBase}) THEN (${montoRecibidoNoRech}) ELSE 0 END AS BIGINT)) as ExactaRecibido,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) THEN 1 ELSE 0 END) as MenorTotalCant,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) THEN (${montoBase}) ELSE 0 END AS BIGINT)) as MenorTotalEstimado,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) THEN (${montoRecibidoNoRech}) ELSE 0 END AS BIGINT)) as MenorTotalRecibido,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) THEN (${montoBase}) - (${montoRecibidoNoRech}) ELSE 0 END AS BIGINT)) as MenorTotalDeltaMenos,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${esSaldadaSalud}) = 1 THEN 1 ELSE 0 END) as MenorSaldadaCant,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${esSaldadaSalud}) = 1 THEN (${montoBase}) ELSE 0 END AS BIGINT)) as MenorSaldadaEstimado,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${esSaldadaSalud}) = 1 THEN (${montoRecibidoNoRech}) ELSE 0 END AS BIGINT)) as MenorSaldadaRecibido,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${esSaldadaSalud}) = 1 THEN (${montoBase}) - (${montoRecibidoNoRech}) ELSE 0 END AS BIGINT)) as MenorSaldadaDeltaDefinitivo,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${montoRecibidoNoRech}) > 0 AND (${esSaldadaSalud}) = 0 THEN 1 ELSE 0 END) as MenorParcialCant,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${montoRecibidoNoRech}) > 0 AND (${esSaldadaSalud}) = 0 THEN (${montoBase}) ELSE 0 END AS BIGINT)) as MenorParcialEstimado,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${montoRecibidoNoRech}) > 0 AND (${esSaldadaSalud}) = 0 THEN (${montoRecibidoNoRech}) ELSE 0 END AS BIGINT)) as MenorParcialRecibido,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${montoRecibidoNoRech}) > 0 AND (${esSaldadaSalud}) = 0 THEN (${montoBase}) - (${montoRecibidoNoRech}) ELSE 0 END AS BIGINT)) as MenorParcialFalta,
                    SUM(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${montoRecibidoNoRech}) = 0 AND (${esSaldadaSalud}) = 0 THEN 1 ELSE 0 END) as MenorSinPagoCant,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${montoRecibidoNoRech}) = 0 AND (${esSaldadaSalud}) = 0 THEN (${montoBase}) ELSE 0 END AS BIGINT)) as MenorSinPagoEstimado,
                    SUM(CAST(CASE WHEN ISNULL(L.Rechazo, 0) = 0 AND (${montoRecibidoNoRech}) < (${montoBase}) AND (${montoRecibidoNoRech}) = 0 AND (${esSaldadaSalud}) = 0 THEN (${montoBase}) ELSE 0 END AS BIGINT)) as MenorSinPagoFalta,
                    SUM(CAST(
                        CASE
                            WHEN ISNULL(L.Rechazo, 0) = 0 THEN
                                CASE
                                    WHEN (${montoRecibidoNoRech}) > (${montoBase}) THEN (${montoBase})
                                    ELSE (${montoRecibidoNoRech})
                                END
                            ELSE 0
                        END AS BIGINT
                    )) as EstimadoCubiertoReal
                FROM LIC_LICENCIA_ACTUAL L
                LEFT JOIN LIC_FUNCIONARIO F ON L.RutFuncionario = F.Rut
                LEFT JOIN LIC_SALUD S ON F.UltimaPrev = S.CodSalud
                LEFT JOIN (
                    SELECT
                        NumeroLicencia,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Aporte' THEN COALESCE(Monto, 0) ELSE 0 END) as MontoAporte,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Aporte', 'Descuento', 'Devolucion') THEN COALESCE(Monto, 0) ELSE 0 END) as MontoSubsidio,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Descuento', 'Devolucion') THEN COALESCE(Monto, 0) ELSE 0 END) as MontoSalud,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Descuento' THEN COALESCE(Monto, 0) ELSE 0 END) as MontoDescuentoBruto,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Devolucion' THEN COALESCE(Monto, 0) ELSE 0 END) as MontoDevolucion,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Aporte' AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantAporte,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Aporte', 'Descuento', 'Devolucion') AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantSubsidio,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Descuento' AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDescuento,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Devolucion' AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDevolucion,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Aporte' THEN COALESCE(DiasPagados, 0) ELSE 0 END) as DiasAporte,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Aporte', 'Descuento', 'Devolucion') THEN COALESCE(DiasPagados, 0) ELSE 0 END) as DiasSubsidio,
                        SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Descuento' THEN COALESCE(DiasPagados, 0) ELSE 0 END) as DiasDescuento,
                        COUNT(*) as CantPagos
                    FROM LIC_DETALLE_PAGO_ACTUAL
                    GROUP BY NumeroLicencia
                ) DP ON L.NumeroLicencia = DP.NumeroLicencia
                WHERE RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP')
                  ${yearWhere}
                  ${sectorFilter}
                GROUP BY ISNULL(MONTH(${criterio}), 0)
                ORDER BY ISNULL(MONTH(${criterio}), 0) ASC
            `);

        const mesesNombres = [
            'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
            'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
        ];
        const mesesCortos = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

        const mapaMes = {};
        for (const r of result.recordset) {
            mapaMes[r.Mes] = r;
        }

        const meses = [];
        const totales = {
            TotalLicencias: 0,
            TotalFuncionarios: 0,
            TotalDias: 0,
            TotalDiasAut: 0,
            LicenciasPagadas: 0,
            LicenciasSinPago: 0,
            LicenciasPagoParcialSalud: 0,
            LicenciasPorCobrarSalud: 0,
            LicenciasSobrepago: 0,
            LicenciasRechazadas: 0,
            AutorizadasPorPagoSaludCant: 0,
            FalsosRechazosPagadosCant: 0,
            FalsosRechazosDobleCobroCant: 0,
            NoRechConDescuentoCant: 0,
            FalsosRechazosCompinCant: 0,
            RechazadasRecuperadasDescCant: 0,
            RechazadasRecuperablesCant: 0,
            RechazadasIncobrablesCant: 0,
            RechazadasRecuperadasCant: 0,
            LicenciasReducidas: 0,
            DiasSubsidio: 0,
            DiasAporte: 0,
            DiasDescuento: 0,
            TotalEstimado: 0,
            EstimadoNoRechazado: 0,
            TotalPagado: 0,
            PagadoNoRechazado: 0,
            PagadoSubsidio: 0,
            PagadoAporte: 0,
            PagadoSaludTotal: 0,
            PagadoDescuentoNoRech: 0,
            PagadoDescuentoFunc: 0,
            FaltaPorCobrar: 0,
            ExcedenteSobreEstimado: 0,
            MontoRechazado: 0,
            MontoRechazadoRecuperable: 0,
            MontoRechazadoIncobrable: 0,
            MontoRechazadoRecuperado: 0,
            MontoAutorizadasPorPagoSalud: 0,
            MontoFalsoRechazoSalud: 0,
            MontoRechazadoDescuentoFunc: 0,
            FaltaPorCobrarTotal: 0,
            LicenciasNoRechazadasCant: 0,
            MayorCant: 0,
            MayorEstimado: 0,
            MayorRecibido: 0,
            MayorDeltaMas: 0,
            ExactaCant: 0,
            ExactaEstimado: 0,
            ExactaRecibido: 0,
            MenorTotalCant: 0,
            MenorTotalEstimado: 0,
            MenorTotalRecibido: 0,
            MenorTotalDeltaMenos: 0,
            MenorSaldadaCant: 0,
            MenorSaldadaEstimado: 0,
            MenorSaldadaRecibido: 0,
            MenorSaldadaDeltaDefinitivo: 0,
            MenorParcialCant: 0,
            MenorParcialEstimado: 0,
            MenorParcialRecibido: 0,
            MenorParcialFalta: 0,
            MenorSinPagoCant: 0,
            MenorSinPagoEstimado: 0,
            MenorSinPagoFalta: 0,
            EstimadoCubiertoReal: 0
        };

        for (let m = 1; m <= 12; m++) {
            const r = mapaMes[m] || {};
            const est = Number(r.TotalEstimado || 0);
            const pag = Number(r.TotalPagado || 0);
            const falta = Number(r.FaltaPorCobrar || 0);
            const totalLic = Number(r.TotalLicencias || 0);
            const licPag = Number(r.LicenciasPagadas || 0);
            const licRech = Number(r.LicenciasRechazadas || 0);
            const mRecup = Number(r.MontoRechazadoRecuperable || 0);
            const mIncob = Number(r.MontoRechazadoIncobrable || 0);

            const rowObj = {
                Mes: m,
                MesNombre: mesesNombres[m - 1],
                MesCorto: mesesCortos[m - 1],
                TotalLicencias: totalLic,
                TotalFuncionarios: Number(r.TotalFuncionarios || 0),
                TotalDias: Number(r.TotalDias || 0),
                TotalDiasAut: Number(r.TotalDiasAut || 0),
                LicenciasPagadas: licPag,
                LicenciasSinPago: Number(r.LicenciasSinPago || 0),
                LicenciasPagoParcialSalud: Number(r.LicenciasPagoParcialSalud || 0),
                LicenciasPorCobrarSalud: Number(r.LicenciasPorCobrarSalud || 0),
                LicenciasSobrepago: Number(r.LicenciasSobrepago || 0),
                LicenciasRechazadas: licRech,
                AutorizadasPorPagoSaludCant: Number(r.AutorizadasPorPagoSaludCant || 0),
                FalsosRechazosPagadosCant: Number(r.FalsosRechazosPagadosCant || 0),
                FalsosRechazosDobleCobroCant: Number(r.FalsosRechazosDobleCobroCant || 0),
                NoRechConDescuentoCant: Number(r.NoRechConDescuentoCant || 0),
                FalsosRechazosCompinCant: Number(r.FalsosRechazosCompinCant || 0),
                RechazadasRecuperadasDescCant: Number(r.RechazadasRecuperadasDescCant || 0),
                RechazadasRecuperablesCant: Number(r.RechazadasRecuperablesCant || 0),
                RechazadasIncobrablesCant: Number(r.RechazadasIncobrablesCant || 0),
                RechazadasRecuperadasCant: Number(r.RechazadasRecuperadasCant || 0),
                LicenciasReducidas: Number(r.LicenciasReducidas || 0),
                DiasSubsidio: Number(r.DiasSubsidio || 0),
                DiasAporte: Number(r.DiasAporte || 0),
                DiasDescuento: Number(r.DiasDescuento || 0),
                TotalEstimado: est,
                EstimadoNoRechazado: Number(r.EstimadoNoRechazado || 0),
                TotalPagado: pag,
                PagadoNoRechazado: Number(r.PagadoNoRechazado || 0),
                PagadoSubsidio: Number(r.PagadoSubsidio || 0),
                PagadoAporte: Number(r.PagadoAporte || 0),
                PagadoSaludTotal: Number(r.PagadoSaludTotal || 0),
                PagadoDescuentoNoRech: Number(r.PagadoDescuentoNoRech || 0),
                PagadoDescuentoFunc: Number(r.PagadoDescuentoFunc || 0),
                FaltaPorCobrar: falta,
                ExcedenteSobreEstimado: Number(r.ExcedenteSobreEstimado || 0),
                MontoRechazado: Number(r.MontoRechazado || 0),
                MontoRechazadoRecuperable: mRecup,
                MontoRechazadoIncobrable: mIncob,
                MontoRechazadoRecuperado: Number(r.MontoRechazadoRecuperado || 0),
                MontoAutorizadasPorPagoSalud: Number(r.MontoAutorizadasPorPagoSalud || 0),
                MontoFalsoRechazoSalud: Number(r.MontoFalsoRechazoSalud || 0),
                MontoRechazadoDescuentoFunc: Number(r.MontoRechazadoDescuentoFunc || 0),
                FaltaPorCobrarTotal: falta + mRecup + mIncob,
                LicenciasNoRechazadasCant: Number(r.LicenciasNoRechazadasCant || 0),
                MayorCant: Number(r.MayorCant || 0),
                MayorEstimado: Number(r.MayorEstimado || 0),
                MayorRecibido: Number(r.MayorRecibido || 0),
                MayorDeltaMas: Number(r.MayorDeltaMas || 0),
                ExactaCant: Number(r.ExactaCant || 0),
                ExactaEstimado: Number(r.ExactaEstimado || 0),
                ExactaRecibido: Number(r.ExactaRecibido || 0),
                MenorTotalCant: Number(r.MenorTotalCant || 0),
                MenorTotalEstimado: Number(r.MenorTotalEstimado || 0),
                MenorTotalRecibido: Number(r.MenorTotalRecibido || 0),
                MenorTotalDeltaMenos: Number(r.MenorTotalDeltaMenos || 0),
                MenorSaldadaCant: Number(r.MenorSaldadaCant || 0),
                MenorSaldadaEstimado: Number(r.MenorSaldadaEstimado || 0),
                MenorSaldadaRecibido: Number(r.MenorSaldadaRecibido || 0),
                MenorSaldadaDeltaDefinitivo: Number(r.MenorSaldadaDeltaDefinitivo || 0),
                MenorParcialCant: Number(r.MenorParcialCant || 0),
                MenorParcialEstimado: Number(r.MenorParcialEstimado || 0),
                MenorParcialRecibido: Number(r.MenorParcialRecibido || 0),
                MenorParcialFalta: Number(r.MenorParcialFalta || 0),
                MenorSinPagoCant: Number(r.MenorSinPagoCant || 0),
                MenorSinPagoEstimado: Number(r.MenorSinPagoEstimado || 0),
                MenorSinPagoFalta: Number(r.MenorSinPagoFalta || 0),
                EstimadoCubiertoReal: Number(r.EstimadoCubiertoReal || 0),
                PorcentajePago: est > 0 ? Number(((pag / est) * 100).toFixed(1)) : 0,
                PorcentajeCobertura: totalLic > 0 ? Number(((licPag / totalLic) * 100).toFixed(1)) : 0
            };

            meses.push(rowObj);

            for (const k of Object.keys(totales)) {
                if (typeof rowObj[k] === 'number') {
                    totales[k] += rowObj[k];
                }
            }
        }

        // Si en vista histórica existen registros con fecha nula (Mes = 0), sumarlos al total general
        if (mapaMes[0]) {
            const r0 = mapaMes[0];
            for (const k of Object.keys(totales)) {
                if (r0[k] !== undefined && k !== 'FaltaPorCobrarTotal') {
                    totales[k] += Number(r0[k] || 0);
                }
            }
            totales.FaltaPorCobrarTotal =
                totales.FaltaPorCobrar + totales.MontoRechazadoRecuperable + totales.MontoRechazadoIncobrable;
        }

        totales.PorcentajePago = totales.TotalEstimado > 0
            ? Number(((totales.TotalPagado / totales.TotalEstimado) * 100).toFixed(1))
            : 0;
        totales.PorcentajeCobertura = totales.TotalLicencias > 0
            ? Number(((totales.LicenciasPagadas / totales.TotalLicencias) * 100).toFixed(1))
            : 0;

        res.json({
            status: 'ok',
            year,
            criterio: req.query.criterio === 'recepcion' ? 'recepcion' : 'desde',
            meses,
            totales
        });
    } catch (err) {
        console.error('Error en GET /api/dashboard/convenio-mensual:', err);
        res.status(500).json({ status: 'error', message: 'Error obteniendo control mensual de convenio' });
    }
});

// Detalle de Licencias con Convenio de un Mes / Año para revisión y exportación a Excel
app.get('/api/dashboard/convenio-mensual/detalle', async (req, res) => {
    try {
        const pool = await getConnection();
        const rawYear = String(req.query.year || '').trim().toLowerCase();
        const isHistorico = rawYear === '' || rawYear === 'historico' || rawYear === 'todos';
        const year = isHistorico ? 'historico' : (parseInt(rawYear, 10) || new Date().getFullYear());
        const month = req.query.month ? parseInt(req.query.month, 10) : 0;
        const criterio = req.query.criterio === 'recepcion' ? 'L.Recepcion' : 'L.Desde';
        const sector = String(req.query.sector || '').toLowerCase();

        const reqDb = pool.request();
        let extraWhere = '';
        if (!isHistorico) {
            reqDb.input('Year', sql.Int, year);
            extraWhere += ` AND YEAR(${criterio}) = @Year `;
        }
        if (month >= 1 && month <= 12) {
            reqDb.input('Month', sql.Int, month);
            extraWhere += ` AND MONTH(${criterio}) = @Month `;
        }
        if (sector === 'educacion') extraWhere += ' AND F.CodUnidad < 600 ';
        else if (sector === 'salud') extraWhere += ' AND F.CodUnidad >= 600 ';

        const montoBase = `CASE WHEN COALESCE(L.PagoEstimado, 0) > 0 THEN COALESCE(L.PagoEstimado, 0) ELSE COALESCE(L.MontoDesc, 0) END`;
        const esSaldadaSalud = `
            CASE
                WHEN ISNULL(L.Rechazo, 0) = 1 THEN 0
                WHEN COALESCE(DP.MontoSalud, 0) = 0 AND COALESCE(DP.CantDevolucion, 0) = 0 AND COALESCE(DP.MontoDescuentoBruto, 0) > 0 THEN 1
                WHEN (ISNULL(S.Descripcion, '') LIKE '%FONASA%' OR F.UltimaPrev = 41) THEN
                    CASE
                        WHEN COALESCE(L.NumDias, 0) <= 3 AND COALESCE(DP.CantAporte, 0) > 0 THEN 1
                        WHEN COALESCE(L.NumDias, 0) > 3 AND COALESCE(DP.CantAporte, 0) > 0 AND COALESCE(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
                ELSE
                    CASE
                        WHEN COALESCE(DP.CantAporte, 0) > 0 OR COALESCE(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
            END
        `;
        const montoDescEfectivo = `CASE WHEN ISNULL(L.Rechazo, 0) = 1 AND COALESCE(DP.CantDevolucion, 0) = 0 AND COALESCE(DP.MontoSalud, 0) = 0 THEN COALESCE(DP.MontoDescuentoBruto, 0) ELSE 0 END`;
        const montoDescNoRech = `
            CASE
                WHEN ISNULL(L.Rechazo, 0) = 0 AND COALESCE(DP.CantDevolucion, 0) = 0 AND COALESCE(DP.MontoDescuentoBruto, 0) > 0
                     AND (COALESCE(DP.MontoSalud, 0) = 0 OR ISNULL(L.regularizado, 0) = 1)
                THEN COALESCE(DP.MontoDescuentoBruto, 0)
                ELSE 0
            END
        `;
        const montoRecibidoNoRech = `(COALESCE(DP.MontoSalud, 0) + (${montoDescNoRech}))`;

        const detRes = await reqDb.query(`
            SELECT
                RTRIM(L.NumeroLicencia) as NumeroLicencia,
                RTRIM(L.RutFuncionario) as Rut,
                RTRIM(ISNULL(F.DV, ISNULL(L.dv, ''))) as DV,
                RTRIM(ISNULL(F.Nombre, '')) + ' ' + RTRIM(ISNULL(F.Paterno, '')) + ' ' + RTRIM(ISNULL(F.Materno, '')) as Funcionario,
                RTRIM(ISNULL(F.vigencia, 'N')) as Vigencia,
                CASE WHEN COALESCE(F.CodUnidad, 0) < 600 THEN 'Educación' ELSE 'Salud' END as Sector,
                COALESCE(F.CodUnidad, 0) as CodUnidad,
                RTRIM(ISNULL(E.Descripcion, '')) as Establecimiento,
                RTRIM(ISNULL(S.Descripcion, '')) as Salud,
                CONVERT(varchar, L.Recepcion, 23) as Recepcion,
                CONVERT(varchar, L.Desde, 23) as Desde,
                CONVERT(varchar, L.Hasta, 23) as Hasta,
                CONVERT(varchar, COALESCE(DP.FechaPagoSaludRaw, DP.FechaPagoRaw), 23) as FechaPago,
                COALESCE(L.NumDias, 0) as NumDias,
                COALESCE(L.DiasAutorizados, 0) as DiasAutorizados,
                COALESCE(DP.DiasSubsidio, 0) as DiasSubsidio,
                COALESCE(DP.DiasAporte, 0) as DiasAporte,
                CASE WHEN COALESCE(DP.CantDevolucion, 0) = 0 THEN COALESCE(DP.DiasDescuento, 0) ELSE 0 END as DiasDescuento,
                (${montoBase}) as PagoEstimado,
                COALESCE(L.PagoEstimado, 0) as PagoEstimadoOriginal,
                COALESCE(L.MontoDesc, 0) as MontoDesc,
                CASE WHEN ISNULL(L.Rechazo, 0) = 0 THEN (${montoRecibidoNoRech}) ELSE COALESCE(DP.MontoSalud, 0) END as MontoPagado,
                COALESCE(DP.MontoSubsidio, 0) as PagadoSubsidio,
                COALESCE(DP.MontoAporte, 0) as PagadoAporte,
                COALESCE(DP.MontoSalud, 0) as PagadoSalud,
                (${montoDescNoRech}) as PagadoDescuentoNoRech,
                COALESCE(DP.MontoDescuentoBruto, 0) as MontoDescuentoBruto,
                COALESCE(DP.CantDevolucion, 0) as CantDevolucion,
                CASE WHEN COALESCE(DP.CantDevolucion, 0) = 0 THEN COALESCE(DP.MontoDescuentoBruto, 0) ELSE 0 END as PagadoDescuento,
                (${esSaldadaSalud}) as EsSaldadaSalud,
                CASE WHEN RTRIM(ISNULL(L.Estado, '')) = 'AUT_PAGO_SALUD' THEN 1 ELSE 0 END as EsAutorizadaPorPagoSalud,
                CASE 
                    WHEN ISNULL(L.Rechazo, 0) = 0 AND (${esSaldadaSalud}) = 0 AND (${montoBase}) > (${montoRecibidoNoRech})
                    THEN (${montoBase}) - (${montoRecibidoNoRech})
                    ELSE 0
                END as FaltaPorCobrar,
                CASE 
                    WHEN ISNULL(L.Rechazo, 0) = 0 THEN
                        CASE
                            WHEN (${esSaldadaSalud}) = 0 AND (${montoBase}) > (${montoRecibidoNoRech})
                            THEN (${montoBase}) - (${montoRecibidoNoRech})
                            ELSE 0
                        END
                    ELSE
                        CASE
                            WHEN (${montoBase}) > (${montoDescEfectivo})
                            THEN (${montoBase}) - (${montoDescEfectivo})
                            ELSE 0
                        END
                END as SaldoPendiente,
                COALESCE(DP.CantPagosSalud, 0) as CantidadPagos,
                ISNULL(L.Rechazo, 0) as Rechazo,
                ISNULL(L.regularizado, 0) as Reducida,
                RTRIM(ISNULL(L.Estado, '')) as Estado,
                RTRIM(ISNULL(L.Autorizada, '')) as Autorizada,
                RTRIM(ISNULL(L.Observacion_Compin, '')) as Observacion_Compin,
                RTRIM(ISNULL(L.Obser_apelacion, '')) as Obser_apelacion,
                RTRIM(ISNULL(L.Observacion, '')) as Observacion
            FROM LIC_LICENCIA_ACTUAL L
            LEFT JOIN LIC_FUNCIONARIO F ON L.RutFuncionario = F.Rut
            LEFT JOIN LIC_ESTABLECIMIENTO E ON F.CodUnidad = E.CodUnidad
            LEFT JOIN LIC_SALUD S ON F.UltimaPrev = S.CodSalud
            LEFT JOIN (
                SELECT
                    NumeroLicencia,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Aporte' THEN COALESCE(Monto, 0) ELSE 0 END) as MontoAporte,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Aporte', 'Descuento', 'Devolucion') THEN COALESCE(Monto, 0) ELSE 0 END) as MontoSubsidio,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Descuento', 'Devolucion') THEN COALESCE(Monto, 0) ELSE 0 END) as MontoSalud,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Descuento' THEN COALESCE(Monto, 0) ELSE 0 END) as MontoDescuentoBruto,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Devolucion' THEN COALESCE(Monto, 0) ELSE 0 END) as MontoDevolucion,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Aporte' AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantAporte,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Aporte', 'Descuento', 'Devolucion') AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantSubsidio,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Descuento' AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDescuento,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Devolucion' AND COALESCE(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDevolucion,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Aporte' THEN COALESCE(DiasPagados, 0) ELSE 0 END) as DiasAporte,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Aporte', 'Descuento', 'Devolucion') THEN COALESCE(DiasPagados, 0) ELSE 0 END) as DiasSubsidio,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) = 'Descuento' THEN COALESCE(DiasPagados, 0) ELSE 0 END) as DiasDescuento,
                    MAX(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Descuento', 'Devolucion') THEN FechaDepCtaCte ELSE NULL END) as FechaPagoSaludRaw,
                    MAX(FechaDepCtaCte) as FechaPagoRaw,
                    SUM(CASE WHEN RTRIM(COALESCE(concepto, '')) NOT IN ('Descuento', 'Devolucion') THEN 1 ELSE 0 END) as CantPagosSalud,
                    COUNT(*) as CantPagos
                FROM LIC_DETALLE_PAGO_ACTUAL
                GROUP BY NumeroLicencia
            ) DP ON L.NumeroLicencia = DP.NumeroLicencia
            WHERE RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP')
              ${extraWhere}
            ORDER BY ${criterio} DESC, L.NumeroLicencia DESC
        `);

        const registros = detRes.recordset.map(r => {
            let diasDemoraPago = null;
            const fechaPagoStr = r.FechaPago || null;
            const fechaBaseStr = r.Recepcion || r.Desde || null;
            if (fechaPagoStr && fechaBaseStr && Number(r.MontoPagado || 0) > 0) {
                const dPago = new Date(`${String(fechaPagoStr).slice(0, 10)}T00:00:00`);
                const dBase = new Date(`${String(fechaBaseStr).slice(0, 10)}T00:00:00`);
                if (!isNaN(dPago.getTime()) && !isNaN(dBase.getTime())) {
                    diasDemoraPago = Math.max(0, Math.round((dPago.getTime() - dBase.getTime()) / (1000 * 60 * 60 * 24)));
                }
            }

            const esRechazada = Boolean(r.Rechazo);
            const esReducida = Boolean(r.Reducida);
            const esVigente = String(r.Vigencia || '').toUpperCase() === 'S';
            const esSaldada = Boolean(r.EsSaldadaSalud);
            const esAutPorPago = Boolean(r.EsAutorizadaPorPagoSalud);
            const esFonasa = /fonasa/i.test(String(r.Salud || ''));
            const numDias = Number(r.NumDias || 0);
            const pagadoSalud = Number(r.PagadoSalud || 0);
            const pagadoSubsidio = Number(r.PagadoSubsidio || 0);
            const pagadoAporte = Number(r.PagadoAporte || 0);
            const pagadoDesc = Number(r.PagadoDescuento || 0);
            const pagadoDescNoRech = Number(r.PagadoDescuentoNoRech || 0);
            const montoRecibidoNoRech = pagadoSalud + pagadoDescNoRech;
            const esDobleCobro =
                !esRechazada &&
                !esReducida &&
                pagadoSalud > 0 &&
                Number(r.CantDevolucion || 0) === 0 &&
                Number(r.MontoDescuentoBruto || 0) > 0;
            const estimado = Number(r.PagoEstimado || 0);
            const tieneSaldoPendienteRech = pagadoDesc === 0 || estimado > pagadoDesc;
            const obsCompin = String(r.Observacion_Compin || '');
            const compinAutorizada = /autorizada|ampliada/i.test(obsCompin);
            const esFalsoRechazoCompin = esRechazada && compinAutorizada;

            let escenarioCobro = 'PAGADA';
            let situacionCobroLabel = 'Saldada (Inst. de Salud)';
            if (esRechazada) {
                if (tieneSaldoPendienteRech) {
                    if (esVigente) {
                        escenarioCobro = 'RECHAZADA_RECUPERABLE';
                        situacionCobroLabel = pagadoDesc > 0
                            ? 'Rechazada en Descuento Parcial (Vigente)'
                            : 'Rechazada Recuperable (Vigente - Desc. Remun.)';
                    } else {
                        escenarioCobro = 'RECHAZADA_INCOBRABLE';
                        situacionCobroLabel = 'Rechazada Incobrable (No Vigente)';
                    }
                } else {
                    escenarioCobro = 'RECHAZADA_RECUPERADA';
                    situacionCobroLabel = 'Rechazada Recuperada (Descuento Remun.)';
                }
            } else if (esSaldada) {
                escenarioCobro = 'PAGADA';
                if (pagadoSalud === 0 && pagadoDescNoRech > 0) {
                    situacionCobroLabel = 'Saldada (Descuento al Trabajador)';
                } else if (esReducida && pagadoSalud > 0 && pagadoDescNoRech > 0) {
                    situacionCobroLabel = 'Saldada (Inst. Salud + Desc. Días Reducidos)';
                } else if (esDobleCobro) {
                    situacionCobroLabel = 'Saldada Inst. Salud (🚨 Doble Cobro: Con Desc. Func.)';
                } else if (esAutPorPago) {
                    situacionCobroLabel = 'Saldada (Autorizada por Pago Inst. Salud)';
                } else if (esFonasa && numDias <= 3) {
                    situacionCobroLabel = 'Saldada (FONASA ≤ 3 días con Aporte)';
                } else if (esFonasa && numDias > 3) {
                    situacionCobroLabel = 'Saldada (FONASA > 3 días con Aporte + Subsidio)';
                } else {
                    situacionCobroLabel = 'Saldada (Inst. Salud con Pago)';
                }
            } else {
                escenarioCobro = 'POR_COBRAR_SALUD';
                if (montoRecibidoNoRech === 0) {
                    situacionCobroLabel = 'Por Cobrar Inst. Salud ($0)';
                } else if (esFonasa && numDias > 3 && pagadoAporte > 0 && pagadoSubsidio === 0) {
                    situacionCobroLabel = 'Por Cobrar Inst. Salud (FONASA > 3d solo Aporte)';
                } else if (esFonasa && numDias > 3 && pagadoSubsidio > 0 && pagadoAporte === 0) {
                    situacionCobroLabel = 'Por Cobrar Inst. Salud (FONASA > 3d solo Subsidio)';
                } else {
                    situacionCobroLabel = 'Por Cobrar Inst. Salud (Pago Parcial)';
                }
            }

            let grupoCuadratura = 'RECHAZADA';
            let estimadoCubierto = 0;
            let deltaFavor = 0;
            let deltaContraDefinitivo = 0;
            let faltaPorCobrarReal = 0;

            if (!esRechazada) {
                if (montoRecibidoNoRech > estimado) {
                    grupoCuadratura = 'MAYOR';
                    estimadoCubierto = estimado;
                    deltaFavor = montoRecibidoNoRech - estimado;
                } else if (montoRecibidoNoRech === estimado) {
                    grupoCuadratura = 'EXACTA';
                    estimadoCubierto = estimado;
                } else {
                    estimadoCubierto = montoRecibidoNoRech;
                    if (esSaldada) {
                        grupoCuadratura = 'MENOR_SALDADA';
                        deltaContraDefinitivo = estimado - montoRecibidoNoRech;
                    } else if (montoRecibidoNoRech > 0) {
                        grupoCuadratura = 'MENOR_PARCIAL';
                        faltaPorCobrarReal = estimado - montoRecibidoNoRech;
                    } else {
                        grupoCuadratura = 'MENOR_SIN_PAGO';
                        faltaPorCobrarReal = estimado;
                    }
                }
            }

            return {
                ...r,
                Vigencia: esVigente ? 'S' : 'N',
                VigenciaLabel: esVigente ? 'Vigente' : 'No Vigente',
                EsSaldadaSalud: esSaldada,
                EsSaldadaPorDescuentoNoRech: !esRechazada && pagadoDescNoRech > 0,
                EsAutorizadaPorPagoSalud: esAutPorPago,
                EsFalsoRechazoPagado: esAutPorPago,
                EsDobleCobro: esDobleCobro,
                EsFalsoRechazoCompin: esFalsoRechazoCompin,
                EscenarioCobro: escenarioCobro,
                SituacionCobroLabel: situacionCobroLabel,
                GrupoCuadratura: grupoCuadratura,
                EstimadoCubierto: estimadoCubierto,
                DeltaFavor: deltaFavor,
                DeltaContraDefinitivo: deltaContraDefinitivo,
                FaltaPorCobrarReal: faltaPorCobrarReal,
                FechaPago: fechaPagoStr,
                DiasDemoraPago: diasDemoraPago
            };
        });

        res.json({
            status: 'ok',
            registros
        });
    } catch (err) {
        console.error('Error en GET /api/dashboard/convenio-mensual/detalle:', err);
        res.status(500).json({ status: 'error', message: 'Error obteniendo detalle mensual de convenio' });
    }
});

app.get('/api/dashboard/stats', async (req, res) => {
    try {
        const pool = await getConnection();
        const { year, month, criterio, startYear, sector, codUnidad, codSalud, vigencia, modulo, mutualidad, tipoSiniestro, tipoAlta } = req.query;
        
        const reqDb = pool.request();
        const campoFecha = criterio === 'recepcion' ? 'L.Recepcion' : 'L.Desde';

        let condition = `NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP')`;
        if (modulo === 'reposo') {
            condition = `IN ('ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra')`;
        } else if (modulo === 'pago-directo') {
            condition = `= 'Pago Directo'`;
        }

        let baseFromAndJoins = `
            FROM LIC_LICENCIA_ACTUAL L
            LEFT JOIN LIC_HISTORICO_PREVISION_ACTUAL HPA 
                ON HPA.Rut = L.RutFuncionario 
                AND HPA.Anio = YEAR(L.Desde) 
                AND HPA.Mes = MONTH(L.Desde)
            LEFT JOIN LIC_FUNCIONARIO F ON L.RutFuncionario = F.Rut
            LEFT JOIN LIC_SALUD S ON COALESCE(HPA.CodSalud, TRY_CAST(F.UltimaPrev AS INT)) = S.CodSalud
        `;

        let filters = "";
        if (year) {
            filters += ` AND YEAR(${campoFecha}) = @Year `;
            reqDb.input('Year', sql.Int, parseInt(year, 10));
        }
        if (month) {
            filters += ` AND MONTH(${campoFecha}) = @Month `;
            reqDb.input('Month', sql.Int, parseInt(month, 10));
        }
        if (startYear) {
            filters += ` AND YEAR(${campoFecha}) >= @StartYear `;
            reqDb.input('StartYear', sql.Int, parseInt(startYear, 10));
        }
        if (sector === 'educacion') {
            filters += " AND F.CodUnidad < 600 ";
        } else if (sector === 'salud') {
            filters += " AND F.CodUnidad >= 600 ";
        }
        if (codUnidad) {
            filters += " AND F.CodUnidad = @CodUnidad ";
            reqDb.input('CodUnidad', sql.Int, parseInt(codUnidad, 10));
        }
        if (codSalud && modulo !== 'reposo') {
            filters += " AND S.CodSalud = @CodSalud ";
            reqDb.input('CodSalud', sql.Int, parseInt(codSalud, 10));
        }
        if (mutualidad && modulo === 'reposo') {
            if (mutualidad === 'ACHS') {
                filters += " AND RTRIM(ISNULL(L.PagoDirecto, '')) IN ('ACHS', 'ACHS OR') ";
            } else if (mutualidad === 'Mutual') {
                filters += " AND RTRIM(ISNULL(L.PagoDirecto, '')) IN ('Mutual', 'Mutual OR') ";
            }
        }
        if (vigencia) {
            filters += " AND F.vigencia = @Vigencia ";
            reqDb.input('Vigencia', sql.VarChar, vigencia);
        }
        if (tipoSiniestro) {
            if (modulo === 'reposo') {
                filters += " AND RTRIM(ISNULL(L.Tipo_Siniestro, '')) = @TipoSiniestro ";
            } else {
                filters += " AND RTRIM(ISNULL(L.Tipo_enferm, '')) = @TipoSiniestro ";
            }
            reqDb.input('TipoSiniestro', sql.NVarChar, tipoSiniestro);
        }
        if (tipoAlta) {
            filters += " AND RTRIM(ISNULL(L.altaAchs, '')) = @TipoAlta ";
            reqDb.input('TipoAlta', sql.VarChar, tipoAlta);
        }

        const dpStatsJoin = `
            LEFT JOIN (
                SELECT
                    NumeroLicencia,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Aporte' AND ISNULL(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantAporte,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) NOT IN ('Aporte', 'Descuento', 'Devolucion') AND ISNULL(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantSubsidio,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Descuento' AND ISNULL(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDescuento,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Devolucion' AND ISNULL(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDevolucion
                FROM LIC_DETALLE_PAGO_ACTUAL
                GROUP BY NumeroLicencia
            ) DP ON DP.NumeroLicencia = L.NumeroLicencia
        `;
        const montoBaseStatsExpr = `CASE WHEN ISNULL(L.PagoEstimado, 0) > 0 THEN ISNULL(L.PagoEstimado, 0) ELSE ISNULL(L.MontoDesc, 0) END`;
        const pagadoStatsExpr = `
            CASE
                WHEN ISNULL(L.Rechazo, 0) = 1 THEN 0
                WHEN ISNULL(DP.CantAporte, 0) = 0 AND ISNULL(DP.CantSubsidio, 0) = 0 AND ISNULL(DP.CantDescuento, 0) > 0 AND ISNULL(DP.CantDevolucion, 0) = 0 THEN 1
                WHEN ${modulo === 'reposo' ? '1 = 0' : "(ISNULL(S.Descripcion, '') LIKE '%FONASA%' OR S.CodSalud = 41)"} THEN
                    CASE
                        WHEN ISNULL(L.NumDias, 0) <= 3 AND ISNULL(DP.CantAporte, 0) > 0 THEN 1
                        WHEN ISNULL(L.NumDias, 0) > 3 AND ISNULL(DP.CantAporte, 0) > 0 AND ISNULL(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
                ELSE
                    CASE
                        WHEN ISNULL(DP.CantAporte, 0) > 0 OR ISNULL(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
            END
        `;

        const buildQuery = (extraCondition) => `
            SELECT COUNT(*) as Cantidad, SUM(CAST(PagoEstimado AS BIGINT)) as TotalMonto
            FROM (
                SELECT L.NumeroLicencia,
                       MAX(${montoBaseStatsExpr}) AS PagoEstimado,
                       MAX(${pagadoStatsExpr}) AS Pagado
                ${baseFromAndJoins}
                ${dpStatsJoin}
                WHERE RTRIM(ISNULL(L.PagoDirecto, '')) ${condition}
                ${filters}
                GROUP BY L.NumeroLicencia
            ) T
            ${extraCondition}
        `;

        // 1. Universo de licencias a evaluar
        const qUniverso = await reqDb.query(buildQuery(""));

        // 2. Licencias pagadas (Saldadas según regla FONASA / Inst. de Salud)
        const qPagadas = await reqDb.query(buildQuery("WHERE Pagado = 1"));

        // 3. Licencias NO pagadas (Impagas / Pendientes de cobro o rechazadas)
        const qNoPagadas = await reqDb.query(buildQuery("WHERE Pagado = 0"));

        // 4. Agrupación por Sector
        const qSector = await reqDb.query(`
            SELECT GroupLabel as Label, 
                   COUNT(*) as Cantidad, 
                   SUM(CAST(PagoEstimado AS BIGINT)) as TotalMonto,
                   SUM(CASE WHEN Pagado = 1 THEN 1 ELSE 0 END) as PagadasCantidad,
                   SUM(CASE WHEN Pagado = 0 THEN 1 ELSE 0 END) as ImpagasCantidad,
                   SUM(CAST(CASE WHEN Pagado = 1 THEN PagoEstimado ELSE 0 END AS BIGINT)) as PagadasMonto,
                   SUM(CAST(CASE WHEN Pagado = 0 THEN PagoEstimado ELSE 0 END AS BIGINT)) as ImpagasMonto
            FROM (
                SELECT L.NumeroLicencia, 
                       MAX(${montoBaseStatsExpr}) AS PagoEstimado,
                       MAX(CASE WHEN ISNULL(F.CodUnidad, 0) < 600 THEN 'Educación' ELSE 'Salud' END) as GroupLabel,
                       MAX(${pagadoStatsExpr}) as Pagado
                ${baseFromAndJoins}
                ${dpStatsJoin}
                WHERE RTRIM(ISNULL(L.PagoDirecto, '')) ${condition}
                ${filters}
                GROUP BY L.NumeroLicencia
            ) T
            GROUP BY GroupLabel
        `);

        // 5. Agrupación por Entidad
        const qEntidad = await reqDb.query(`
            SELECT GroupLabel as Label, 
                   COUNT(*) as Cantidad, 
                   SUM(CAST(PagoEstimado AS BIGINT)) as TotalMonto,
                   SUM(CASE WHEN Pagado = 1 THEN 1 ELSE 0 END) as PagadasCantidad,
                   SUM(CASE WHEN Pagado = 0 THEN 1 ELSE 0 END) as ImpagasCantidad,
                   SUM(CAST(CASE WHEN Pagado = 1 THEN PagoEstimado ELSE 0 END AS BIGINT)) as PagadasMonto,
                   SUM(CAST(CASE WHEN Pagado = 0 THEN PagoEstimado ELSE 0 END AS BIGINT)) as ImpagasMonto
            FROM (
                SELECT L.NumeroLicencia, 
                       MAX(${montoBaseStatsExpr}) AS PagoEstimado,
                       MAX(ISNULL(${modulo === 'reposo' ? "RTRIM(L.PagoDirecto)" : "S.Descripcion"}, 'Sin Entidad')) as GroupLabel,
                       MAX(${pagadoStatsExpr}) as Pagado
                ${baseFromAndJoins}
                ${dpStatsJoin}
                WHERE RTRIM(ISNULL(L.PagoDirecto, '')) ${condition}
                ${filters}
                GROUP BY L.NumeroLicencia
            ) T
            GROUP BY GroupLabel
        `);

        // 6. Agrupación por Mes (Enero a Diciembre según criterio de fecha)
        const qMes = await reqDb.query(`
            SELECT MesNum,
                   COUNT(*) as Cantidad,
                   SUM(CAST(PagoEstimado AS BIGINT)) as TotalMonto,
                   SUM(CASE WHEN Pagado = 1 THEN 1 ELSE 0 END) as PagadasCantidad,
                   SUM(CASE WHEN Pagado = 0 THEN 1 ELSE 0 END) as ImpagasCantidad,
                   SUM(CAST(CASE WHEN Pagado = 1 THEN PagoEstimado ELSE 0 END AS BIGINT)) as PagadasMonto,
                   SUM(CAST(CASE WHEN Pagado = 0 THEN PagoEstimado ELSE 0 END AS BIGINT)) as ImpagasMonto
            FROM (
                SELECT L.NumeroLicencia,
                       MAX(MONTH(${campoFecha})) as MesNum,
                       MAX(${montoBaseStatsExpr}) AS PagoEstimado,
                       MAX(${pagadoStatsExpr}) as Pagado
                ${baseFromAndJoins}
                ${dpStatsJoin}
                WHERE RTRIM(ISNULL(L.PagoDirecto, '')) ${condition}
                ${filters}
                GROUP BY L.NumeroLicencia
            ) T
            WHERE MesNum BETWEEN 1 AND 12
            GROUP BY MesNum
            ORDER BY MesNum ASC
        `);

        const mesesNombres = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
        const mesesCompletos = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
        const mapaMes = {};
        for (const r of qMes.recordset) {
            mapaMes[r.MesNum] = r;
        }
        const porMes = [];
        for (let m = 1; m <= 12; m++) {
            const rm = mapaMes[m] || {};
            porMes.push({
                Mes: m,
                Label: mesesNombres[m - 1],
                MesNombre: mesesCompletos[m - 1],
                Cantidad: Number(rm.Cantidad || 0),
                TotalMonto: Number(rm.TotalMonto || 0),
                PagadasCantidad: Number(rm.PagadasCantidad || 0),
                ImpagasCantidad: Number(rm.ImpagasCantidad || 0),
                PagadasMonto: Number(rm.PagadasMonto || 0),
                ImpagasMonto: Number(rm.ImpagasMonto || 0)
            });
        }

        res.json({ 
            status: 'ok', 
            data: {
                criterio: criterio === 'recepcion' ? 'recepcion' : 'desde',
                universo: qUniverso.recordset[0] || { Cantidad: 0, TotalMonto: 0 },
                pagadas: qPagadas.recordset[0] || { Cantidad: 0, TotalMonto: 0 },
                noPagadas: qNoPagadas.recordset[0] || { Cantidad: 0, TotalMonto: 0 },
                composicionCantidad: [
                    { name: 'Pagadas', value: qPagadas.recordset[0]?.Cantidad || 0 },
                    { name: 'Impagas', value: qNoPagadas.recordset[0]?.Cantidad || 0 }
                ],
                porSector: qSector.recordset,
                porEntidad: qEntidad.recordset,
                porMes
            }
        });
    } catch (error) {
        console.error('Stats error:', error);
        res.status(500).json({ status: 'error', message: 'Error obteniendo estadísticas' });
    }
});


// Dashboard advanced stats endpoint
app.get('/api/dashboard/advanced-stats', async (req, res) => {
    try {
        const pool = await getConnection();
        const { year, startYear, sector, codUnidad, codSalud, vigencia, modulo, mutualidad, tipoSiniestro, tipoAlta } = req.query;
        
        const reqDb = pool.request();

        let condition = "NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP')";
        if (modulo === 'reposo') {
            condition = "IN ('ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra')";
        } else if (modulo === 'pago-directo') {
            condition = "= 'Pago Directo'";
        }

        let baseFromAndJoins = `
            FROM LIC_LICENCIA_ACTUAL L
            LEFT JOIN LIC_HISTORICO_PREVISION_ACTUAL HPA 
                ON HPA.Rut = L.RutFuncionario 
                AND HPA.Anio = YEAR(L.Desde) 
                AND HPA.Mes = MONTH(L.Desde)
            LEFT JOIN LIC_FUNCIONARIO F ON L.RutFuncionario = F.Rut
            LEFT JOIN LIC_SALUD S ON COALESCE(HPA.CodSalud, TRY_CAST(F.UltimaPrev AS INT)) = S.CodSalud
            LEFT JOIN LIC_ESTABLECIMIENTO E ON F.CodUnidad = E.CodUnidad
        `;

        let filters = "";
        if (year) {
            filters += " AND YEAR(L.Desde) = @Year ";
            reqDb.input('Year', require('mssql').Int, parseInt(year, 10));
        }
        if (startYear) {
            filters += " AND YEAR(L.Desde) >= @StartYear ";
            reqDb.input('StartYear', require('mssql').Int, parseInt(startYear, 10));
        }
        if (sector === 'educacion') {
            filters += " AND F.CodUnidad < 600 ";
        } else if (sector === 'salud') {
            filters += " AND F.CodUnidad >= 600 ";
        }
        if (codUnidad) {
            filters += " AND F.CodUnidad = @CodUnidad ";
            reqDb.input('CodUnidad', require('mssql').Int, parseInt(codUnidad, 10));
        }
        if (codSalud && modulo !== 'reposo') {
            filters += " AND S.CodSalud = @CodSalud ";
            reqDb.input('CodSalud', require('mssql').Int, parseInt(codSalud, 10));
        }
        if (mutualidad && modulo === 'reposo') {
            if (mutualidad === 'ACHS') {
                filters += " AND RTRIM(ISNULL(L.PagoDirecto, '')) IN ('ACHS', 'ACHS OR') ";
            } else if (mutualidad === 'Mutual') {
                filters += " AND RTRIM(ISNULL(L.PagoDirecto, '')) IN ('Mutual', 'Mutual OR') ";
            }
        }
        if (vigencia) {
            filters += " AND F.vigencia = @Vigencia ";
            reqDb.input('Vigencia', require('mssql').VarChar, vigencia);
        }
        if (tipoSiniestro) {
            if (modulo === 'reposo') {
                filters += " AND RTRIM(ISNULL(L.Tipo_Siniestro, '')) = @TipoSiniestro ";
            } else {
                filters += " AND RTRIM(ISNULL(L.Tipo_enferm, '')) = @TipoSiniestro ";
            }
            reqDb.input('TipoSiniestro', require('mssql').NVarChar, tipoSiniestro);
        }
        if (tipoAlta) {
            filters += " AND RTRIM(ISNULL(L.altaAchs, '')) = @TipoAlta ";
            reqDb.input('TipoAlta', require('mssql').VarChar, tipoAlta);
        }

        const baseWhere = `WHERE RTRIM(ISNULL(L.PagoDirecto, '')) ${condition} ${filters}`;

        const montoBaseAdvExpr = `CASE WHEN ISNULL(L.PagoEstimado, 0) > 0 THEN ISNULL(L.PagoEstimado, 0) ELSE ISNULL(L.MontoDesc, 0) END`;

        // 1. Evolucion Mensual
        const qEvolucion = await reqDb.query(`
            SELECT 
                MONTH(L.Desde) as Mes,
                COUNT(DISTINCT L.NumeroLicencia) as Cantidad,
                SUM(${montoBaseAdvExpr}) as TotalMonto
            ${baseFromAndJoins}
            ${baseWhere}
            GROUP BY MONTH(L.Desde)
            ORDER BY MONTH(L.Desde) ASC
        `);

        // 2. Top 10 Siniestros/Enfermedades
        const qSiniestros = await reqDb.query(`
            SELECT TOP 10
                ISNULL(NULLIF(RTRIM(L.Tipo_Siniestro), ''), ISNULL(NULLIF(RTRIM(L.Tipo_enferm), ''), 'Sin Especificar')) as Motivo,
                COUNT(DISTINCT L.NumeroLicencia) as Cantidad
            ${baseFromAndJoins}
            ${baseWhere}
            GROUP BY ISNULL(NULLIF(RTRIM(L.Tipo_Siniestro), ''), ISNULL(NULLIF(RTRIM(L.Tipo_enferm), ''), 'Sin Especificar'))
            ORDER BY Cantidad DESC
        `);

        // 3. Distribucion por Rangos de Dias
        const qDias = await reqDb.query(`
            SELECT 
                RangoDias as Rango,
                COUNT(*) as Cantidad
            FROM (
                SELECT 
                    L.NumeroLicencia,
                    MAX(ISNULL(L.NumDias, 0)) as Dias,
                    CASE 
                        WHEN MAX(ISNULL(L.NumDias, 0)) BETWEEN 1 AND 3 THEN '1-3 Días'
                        WHEN MAX(ISNULL(L.NumDias, 0)) BETWEEN 4 AND 7 THEN '4-7 Días'
                        WHEN MAX(ISNULL(L.NumDias, 0)) BETWEEN 8 AND 15 THEN '8-15 Días'
                        ELSE '16+ Días'
                    END as RangoDias
                ${baseFromAndJoins}
                ${baseWhere}
                GROUP BY L.NumeroLicencia
            ) T
            GROUP BY RangoDias
        `);

        // 4. Top 10 Establecimientos
        const qEstablecimientos = await reqDb.query(`
            SELECT TOP 10
                ISNULL(RTRIM(E.Descripcion), 'Sin Establecimiento') as Establecimiento,
                COUNT(DISTINCT L.NumeroLicencia) as Cantidad,
                SUM(${montoBaseAdvExpr}) as TotalMonto
            ${baseFromAndJoins}
            ${baseWhere}
            GROUP BY ISNULL(RTRIM(E.Descripcion), 'Sin Establecimiento')
            ORDER BY Cantidad DESC
        `);

        res.json({ 
            status: 'ok', 
            data: {
                evolucion: qEvolucion.recordset,
                siniestros: qSiniestros.recordset,
                dias: qDias.recordset,
                establecimientos: qEstablecimientos.recordset
            }
        });
    } catch (error) {
        console.error('Advanced Stats error:', error);
        res.status(500).json({ status: 'error', message: 'Error obteniendo estadisticas avanzadas' });
    }
});

// Endpoint para dominios (Combos de filtros)
app.get('/api/dominios', async (req, res) => {
    try {
        const pool = await getConnection();
        const salud = await pool.request().query('SELECT CodSalud, Descripcion FROM LIC_SALUD ORDER BY Descripcion ASC');
        const unidades = await pool.request().query('SELECT CodUnidad, Descripcion FROM LIC_ESTABLECIMIENTO ORDER BY Descripcion ASC');
        res.json({
            status: 'ok',
            data: {
                salud: salud.recordset,
                unidades: unidades.recordset
            }
        });
    } catch (error) {
        console.error('Error fetching dominios:', error);
        res.status(500).json({ status: 'error', message: 'Error fetching dominios' });
    }
});

// Detalle de licencias (Universo, Pagadas, Impagas)
app.get('/api/licencias/detalle', async (req, res) => {
    try {
        const pool = await getConnection();
        const { year, month, criterio, startYear, type, sector, codUnidad, codSalud, vigencia, modulo, mutualidad, tipoSiniestro, tipoAlta } = req.query; // type: 'universo', 'pagadas', 'impagas'
        const campoFecha = criterio === 'recepcion' ? 'L.Recepcion' : 'L.Desde';

        let condition = `NOT IN ('Nula', 'Pago Directo', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra', 'PPP')`;
        if (modulo === 'reposo') {
            condition = `IN ('ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra')`;
        } else if (modulo === 'pago-directo') {
            condition = `= 'Pago Directo'`;
        }

        let query = `
            SELECT 
                F.Nombre, F.Paterno, F.Materno, F.CodUnidad, 
                MAX(S.Descripcion) AS SaludDescripcion, 
                NULL AS NumeroDocumento, 
                0 AS MONTOPAG, 
                0 AS DIASPAG, 
                NULL AS concepto, 
                F.Rut, F.DV, 
                L.PagoDirecto, 
                L.NumDias AS NUMDIAS, 
                L.Recepcion, L.Desde, L.Hasta, L.NumeroLicencia, L.Maternal, L.Parcial, 
                L.Rechazo, L.Observacion, L.Observacion_Compin, L.Estado, L.Autorizada, L.Obser_apelacion, L.Compin, 
                L.Apelacion, L.Tipo_enferm, L.MontoDesc, L.regularizado, 
                (CASE WHEN ISNULL(L.PagoEstimado, 0) > 0 THEN ISNULL(L.PagoEstimado, 0) ELSE ISNULL(L.MontoDesc, 0) END) AS PagoEstimado, 
                L.Descuento, 
                L.TipoLic, 
                YEAR(${campoFecha}) AS año, 
                MONTH(${campoFecha}) AS mes, 
                MAX(P.Descripcion) AS PrevisionDescripcion, 
                F.vigencia, L.Retenida, L.Pendiente, L.Observacion_CajaLA,
                CASE 
                    WHEN L.altaAchs = 'ADF' THEN 'Alta Diferida'
                    WHEN L.altaAchs = 'ADI' THEN 'Alta Día'
                    WHEN L.altaAchs = 'AIN' THEN 'Alta Inmediata'
                    WHEN L.altaAchs = 'TAD' THEN 'Termino Rep. Admin'
                    WHEN L.altaAchs = 'TIN' THEN 'Termino Rep. Inasi'
                END AS ALTA_ACHS,
                CASE
                    WHEN F.CodUnidad < 600 THEN 'Educación'
                    WHEN F.CodUnidad >= 600 THEN 'Salud'
                    ELSE 'Desconocido'
                END AS Sector
            FROM LIC_LICENCIA_ACTUAL L
            LEFT JOIN LIC_HISTORICO_PREVISION_ACTUAL HPA 
                ON HPA.Rut = L.RutFuncionario 
                AND HPA.Anio = YEAR(L.Desde) 
                AND HPA.Mes = MONTH(L.Desde)
            LEFT JOIN LIC_FUNCIONARIO F ON L.RutFuncionario = F.Rut
            LEFT JOIN LIC_SALUD S ON COALESCE(HPA.CodSalud, TRY_CAST(F.UltimaPrev AS INT)) = S.CodSalud
            LEFT JOIN LIC_PREVISION P ON HPA.CodPrevision = P.CodPrevision
            LEFT JOIN (
                SELECT
                    NumeroLicencia,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Aporte' AND ISNULL(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantAporte,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) NOT IN ('Aporte', 'Descuento', 'Devolucion') AND ISNULL(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantSubsidio,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Descuento' AND ISNULL(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDescuento,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Devolucion' AND ISNULL(Monto, 0) > 0 THEN 1 ELSE 0 END) as CantDevolucion
                FROM LIC_DETALLE_PAGO_ACTUAL
                GROUP BY NumeroLicencia
            ) DP ON DP.NumeroLicencia = L.NumeroLicencia
            WHERE RTRIM(ISNULL(L.PagoDirecto, '')) ${condition}
        `;

        const request = pool.request();

        if (year) {
            query += ` AND YEAR(${campoFecha}) = @Year `;
            request.input('Year', sql.Int, parseInt(year, 10));
        }
        if (month) {
            query += ` AND MONTH(${campoFecha}) = @Month `;
            request.input('Month', sql.Int, parseInt(month, 10));
        }
        if (startYear) {
            query += ` AND YEAR(${campoFecha}) >= @StartYear `;
            request.input('StartYear', sql.Int, parseInt(startYear, 10));
        }
        if (sector === 'educacion') {
            query += ` AND F.CodUnidad < 600 `;
        } else if (sector === 'salud') {
            query += ` AND F.CodUnidad >= 600 `;
        }
        if (codUnidad) {
            query += ` AND F.CodUnidad = @CodUnidad `;
            request.input('CodUnidad', sql.Int, parseInt(codUnidad, 10));
        }
        if (codSalud && modulo !== 'reposo') {
            query += ` AND S.CodSalud = @CodSalud `;
            request.input('CodSalud', sql.Int, parseInt(codSalud, 10));
        }
        if (mutualidad && modulo === 'reposo') {
            if (mutualidad === 'ACHS') {
                query += " AND RTRIM(ISNULL(L.PagoDirecto, '')) IN ('ACHS', 'ACHS OR') ";
            } else if (mutualidad === 'Mutual') {
                query += " AND RTRIM(ISNULL(L.PagoDirecto, '')) IN ('Mutual', 'Mutual OR') ";
            }
        }
        if (vigencia) {
            query += ` AND F.vigencia = @Vigencia `;
            request.input('Vigencia', sql.VarChar, vigencia);
        }
        if (tipoSiniestro) {
            if (modulo === 'reposo') {
                query += " AND RTRIM(ISNULL(L.Tipo_Siniestro, '')) = @TipoSiniestro ";
            } else {
                query += " AND RTRIM(ISNULL(L.Tipo_enferm, '')) = @TipoSiniestro ";
            }
            request.input('TipoSiniestro', sql.NVarChar, tipoSiniestro);
        }
        if (tipoAlta) {
            query += " AND RTRIM(ISNULL(L.altaAchs, '')) = @TipoAlta ";
            request.input('TipoAlta', sql.VarChar, tipoAlta);
        }

        const pagadoDetalleExpr = `
            CASE
                WHEN ISNULL(L.Rechazo, 0) = 1 THEN 0
                WHEN ISNULL(DP.CantAporte, 0) = 0 AND ISNULL(DP.CantSubsidio, 0) = 0 AND ISNULL(DP.CantDescuento, 0) > 0 AND ISNULL(DP.CantDevolucion, 0) = 0 THEN 1
                WHEN ${modulo === 'reposo' ? '1 = 0' : "(ISNULL(S.Descripcion, '') LIKE '%FONASA%' OR S.CodSalud = 41)"} THEN
                    CASE
                        WHEN ISNULL(L.NumDias, 0) <= 3 AND ISNULL(DP.CantAporte, 0) > 0 THEN 1
                        WHEN ISNULL(L.NumDias, 0) > 3 AND ISNULL(DP.CantAporte, 0) > 0 AND ISNULL(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
                ELSE
                    CASE
                        WHEN ISNULL(DP.CantAporte, 0) > 0 OR ISNULL(DP.CantSubsidio, 0) > 0 THEN 1
                        ELSE 0
                    END
            END
        `;

        // Condición para el tipo de detalle
        if (type === 'pagadas') {
            query += ` AND (${pagadoDetalleExpr}) = 1 `;
        } else if (type === 'impagas') {
            query += ` AND (${pagadoDetalleExpr}) = 0 `;
        }

        query += `
            GROUP BY 
                F.Rut, F.DV, F.Nombre, F.Paterno, F.Materno, F.CodUnidad, 
                L.PagoDirecto, L.Recepcion, L.Desde, L.Hasta, L.NumeroLicencia, L.Maternal, L.Parcial, 
                L.Rechazo, L.Observacion, L.Observacion_Compin, L.Estado, L.Autorizada, L.Obser_apelacion, L.Compin, 
                L.Apelacion, L.Tipo_enferm, L.MontoDesc, L.PagoEstimado, L.regularizado, 
                L.Descuento, L.TipoLic, L.NumDias, F.vigencia, L.Retenida, 
                L.Pendiente, L.Observacion_CajaLA, L.altaAchs
            ORDER BY L.NumeroLicencia ASC
        `;

        const result = await request.query(query);
        res.json({ status: 'ok', data: result.recordset });
    } catch (error) {
        console.error('Detalle error:', error);
        res.status(500).json({ status: 'error', message: 'Error obteniendo detalle' });
    }
});


// Info Gestión - Funcionarios
app.get('/api/info-gestion/funcionarios', async (req, res) => {
    try {
        const pool = await getConnection();
        const { fechaDesde, fechaHasta, minDias, unidad, sucursal, rutFiltro } = req.query;
        
        let desde = fechaDesde || '2024-08-01';
        let hasta = fechaHasta || '2026-08-31';
        let dias = parseInt(minDias, 10) || 180;

        const reqDb = pool.request();
        reqDb.input('Desde', sql.Date, desde);
        reqDb.input('Hasta', sql.Date, hasta);
        reqDb.input('MinDias', sql.Int, dias);

        let dynamicFilters = "";
        if (unidad) {
            dynamicFilters += " AND P.[NOMBRE UNIDAD] = @Unidad ";
            reqDb.input('Unidad', sql.NVarChar, unidad);
        }
        if (sucursal) {
            dynamicFilters += " AND P.NOMBRE_SUCURSAL = @Sucursal ";
            reqDb.input('Sucursal', sql.NVarChar, sucursal);
        }
        if (rutFiltro) {
            dynamicFilters += " AND P.[RUT EMPLEADO] = @RutFiltro ";
            reqDb.input('RutFiltro', sql.VarChar, rutFiltro);
        }

        const query = `
            SELECT 
                P.[RUT EMPLEADO] as Rut, 
                P.DV as Dv, 
                P.PATERNO as Apellido_Paterno, 
                P.MATERNO as Apellido_Materno, 
                P.NOMBRE as Nombre, 
                P.NOMBRE_SUCURSAL, 
                P.[NOMBRE UNIDAD] as NOMBRE_UNIDAD, 
                SUM(L.NumDias) as Total_Dias,
                MAX(CASE WHEN CAST(GETDATE() AS DATE) BETWEEN L.Desde AND L.Hasta THEN 1 ELSE 0 END) as Tiene_Vigente
            FROM dbo.Personal P
            INNER JOIN dbo.LIC_LICENCIA_ACTUAL L ON L.RutFuncionario = P.[RUT EMPLEADO]
            INNER JOIN dbo.LIC_PAGO_ACTUAL LPA ON L.NumeroLicencia = LPA.NumeroLicencia
            WHERE L.Desde >= @Desde AND L.hasta <= @Hasta
            AND RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra','PPP')
            AND ISNULL(L.Tipo_enferm, '') <> 'Maternal'
            ${dynamicFilters}
            GROUP BY 
                P.[RUT EMPLEADO], P.DV, P.PATERNO, P.MATERNO, P.NOMBRE, P.NOMBRE_SUCURSAL, P.[NOMBRE UNIDAD]
            HAVING SUM(L.NumDias) >= @MinDias
            ORDER BY P.[RUT EMPLEADO] DESC
        `;

        const result = await reqDb.query(query);
        res.json({ status: 'ok', data: result.recordset });
    } catch (err) {
        console.error("Error en info-gestion/funcionarios:", err);
        res.status(500).json({ error: "Error al obtener info gestion", details: err.message });
    }
});


app.get('/api/info-gestion/filtros', async (req, res) => {
    try {
        const pool = await getConnection();
        
        const reqDbUnidades = pool.request();
        const unidades = await reqDbUnidades.query("SELECT DISTINCT [NOMBRE UNIDAD] as Unidad FROM dbo.Personal WHERE [NOMBRE UNIDAD] IS NOT NULL AND RTRIM([NOMBRE UNIDAD]) <> '' ORDER BY [NOMBRE UNIDAD]");
        
        const reqDbSucursales = pool.request();
        const sucursales = await reqDbSucursales.query("SELECT DISTINCT NOMBRE_SUCURSAL as Sucursal FROM dbo.Personal WHERE NOMBRE_SUCURSAL IS NOT NULL AND RTRIM(NOMBRE_SUCURSAL) <> '' ORDER BY NOMBRE_SUCURSAL");

        res.json({
            status: 'ok',
            data: {
                unidades: unidades.recordset.map(r => r.Unidad),
                sucursales: sucursales.recordset.map(r => r.Sucursal)
            }
        });
    } catch (err) {
        console.error("Error en info-gestion/filtros:", err);
        res.status(500).json({ error: "Error al obtener filtros", details: err.message });
    }
});

app.get('/api/info-gestion/funcionarios/detalle', async (req, res) => {
    try {
        const pool = await getConnection();
        const { rut, fechaDesde, fechaHasta } = req.query;
        
        let desde = fechaDesde || '2024-08-01';
        let hasta = fechaHasta || '2026-08-31';

        const reqDb = pool.request();
        reqDb.input('Rut', sql.VarChar, rut.toString());
        reqDb.input('Desde', sql.Date, desde);
        reqDb.input('Hasta', sql.Date, hasta);

        const query = `
            SELECT 
                P.[RUT EMPLEADO] + '-' + P.DV AS Rut,
                P.NOMBRE AS Nombre,
                P.PATERNO + ' ' + P.MATERNO AS Apellidos,
                P.NOMBRE_SUCURSAL AS Cenco,
                L.Recepcion AS Fecha_Recepcion,
                L.NumeroLicencia, 
                L.Desde, 
                L.hasta as Hasta,
                L.Observacion,
                P.VIGENCIA AS Vigencia
            FROM dbo.LIC_LICENCIA_ACTUAL L
            INNER JOIN dbo.Personal P ON L.RutFuncionario = P.[RUT EMPLEADO]
            INNER JOIN dbo.LIC_PAGO_ACTUAL LPA ON L.NumeroLicencia = LPA.NumeroLicencia
            WHERE L.RutFuncionario = @Rut
            AND L.Desde >= @Desde AND L.hasta <= @Hasta
            AND RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra','PPP')
            AND ISNULL(L.Tipo_enferm, '') <> 'Maternal'
            ORDER BY L.Desde DESC
        `;

        const result = await reqDb.query(query);
        res.json({ status: 'ok', data: result.recordset });
    } catch (err) {
        console.error("Error en info-gestion/funcionarios/detalle:", err);
        res.status(500).json({ error: "Error al obtener detalle", details: err.message });
    }
});


// Info Gestion - Detalle Global
app.get('/api/info-gestion/funcionarios/detalle-global', async (req, res) => {
    try {
        const pool = await getConnection();
        const { fechaDesde, fechaHasta, minDias, unidad, sucursal, rutFiltro } = req.query;
        
        let desde = fechaDesde || '2024-08-01';
        let hasta = fechaHasta || '2026-08-31';
        let dias = parseInt(minDias, 10) || 180;

        const reqDb = pool.request();
        reqDb.input('Desde', sql.Date, desde);
        reqDb.input('Hasta', sql.Date, hasta);
        reqDb.input('MinDias', sql.Int, dias);

        let dynamicFilters = "";
        if (unidad) {
            dynamicFilters += " AND P.[NOMBRE UNIDAD] = @Unidad ";
            reqDb.input('Unidad', sql.NVarChar, unidad);
        }
        if (sucursal) {
            dynamicFilters += " AND P.NOMBRE_SUCURSAL = @Sucursal ";
            reqDb.input('Sucursal', sql.NVarChar, sucursal);
        }
        if (rutFiltro) {
            dynamicFilters += " AND P.[RUT EMPLEADO] = @RutFiltro ";
            reqDb.input('RutFiltro', sql.VarChar, rutFiltro);
        }

        const query = `
            WITH Filtrados AS (
                SELECT P.[RUT EMPLEADO]
                FROM dbo.Personal P
                INNER JOIN dbo.LIC_LICENCIA_ACTUAL L ON L.RutFuncionario = P.[RUT EMPLEADO]
                INNER JOIN dbo.LIC_PAGO_ACTUAL LPA ON L.NumeroLicencia = LPA.NumeroLicencia
                WHERE L.Desde >= @Desde AND L.hasta <= @Hasta
                AND RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra','PPP')
                AND ISNULL(L.Tipo_enferm, '') <> 'Maternal'
                ${dynamicFilters}
                GROUP BY P.[RUT EMPLEADO]
                HAVING SUM(L.NumDias) >= @MinDias
            )
            SELECT 
                P.[RUT EMPLEADO] + '-' + P.DV AS Rut,
                P.NOMBRE AS Nombre,
                P.PATERNO + ' ' + P.MATERNO AS Apellidos,
                P.NOMBRE_SUCURSAL AS Cenco,
                L.Recepcion AS Fecha_Recepcion,
                L.NumeroLicencia, 
                L.Desde, 
                L.hasta as Hasta,
                L.Observacion,
                P.VIGENCIA AS Vigencia
            FROM dbo.LIC_LICENCIA_ACTUAL L
            INNER JOIN dbo.Personal P ON L.RutFuncionario = P.[RUT EMPLEADO]
            INNER JOIN dbo.LIC_PAGO_ACTUAL LPA ON L.NumeroLicencia = LPA.NumeroLicencia
            INNER JOIN Filtrados F ON P.[RUT EMPLEADO] = F.[RUT EMPLEADO]
            WHERE L.Desde >= @Desde AND L.hasta <= @Hasta
            AND RTRIM(ISNULL(L.PagoDirecto, '')) NOT IN ('Nula', 'ACHS', 'ACHS OR', 'Mutual', 'Mutual OR', 'Otra','PPP')
            AND ISNULL(L.Tipo_enferm, '') <> 'Maternal'
            ORDER BY P.[RUT EMPLEADO], L.Desde DESC
        `;

        const result = await reqDb.query(query);
        res.json({ status: 'ok', data: result.recordset });
    } catch (err) {
        console.error("Error en info-gestion/funcionarios/detalle-global:", err);
        res.status(500).json({ error: "Error al obtener detalle global", details: err.message });
    }
});


// Info Gestin - Pago Licencias (Rechazadas y Sin Resolucin)
app.get('/api/info-gestion/pago-licencias', async (req, res) => {
    try {
        const pool = await getConnection();
        const { tipo, fechaDesde, fechaHasta, rutFiltro } = req.query;
        
        let desde = fechaDesde || '2024-01-01';
        let hasta = fechaHasta || '2026-12-31';

        const reqDb = pool.request();
        reqDb.input('Desde', sql.Date, desde);
        reqDb.input('Hasta', sql.Date, hasta);

        let tipoCondition = "";
        if (tipo === 'rechazadas') {
            tipoCondition = " AND L.Rechazo = 1 ";
        } else if (tipo === 'sin-resolucion') {
            tipoCondition = " AND L.Rechazo = 0 AND ISNULL(RTRIM(CAST(L.Obser_apelacion AS NVARCHAR(MAX))), '') = '' ";
        } else {
            return res.status(400).json({ error: "Tipo invalido" });
        }

        let rutCondition = "";
        if (rutFiltro) {
            rutCondition = " AND P.[RUT EMPLEADO] = @RutFiltro ";
            reqDb.input('RutFiltro', sql.VarChar, rutFiltro);
        }

        const montoBaseLicExpr = `(CASE WHEN ISNULL(L.PagoEstimado, 0) > 0 THEN ISNULL(L.PagoEstimado, 0) ELSE ISNULL(L.MontoDesc, 0) END)`;
        const montoRecupExpr = `(CASE WHEN ISNULL(L.Rechazo, 0) = 1 THEN (CASE WHEN ISNULL(Detalle.MontoDevolucion, 0) = 0 AND ISNULL(Detalle.MontoSalud, 0) = 0 THEN ISNULL(Detalle.MontoDescuento, 0) ELSE 0 END) ELSE ISNULL(Detalle.MontoSalud, 0) END)`;

        const query = `
            SELECT 
                P.[RUT EMPLEADO] AS Rut, 
                P.DV AS Dv, 
                P.PATERNO AS Apellido_Paterno, 
                P.MATERNO AS Apellido_Materno, 
                P.NOMBRE AS Nombre, 
                P.NOMBRE_SUCURSAL AS Sector, 
                P.[NOMBRE UNIDAD] AS Unidad,
                L.NumeroLicencia, 
                L.Desde, 
                L.Hasta, 
                L.NumDias,
                L.Obser_apelacion,
                ISNULL(L.MontoDesc, 0) AS MontoDesc,
                ${montoBaseLicExpr} AS PagoEstimado,
                ${montoRecupExpr} AS PagoRecuperado,
                (CASE WHEN ${montoBaseLicExpr} > ${montoRecupExpr} THEN ${montoBaseLicExpr} - ${montoRecupExpr} ELSE 0 END) AS PagoPorRecuperar,
                (ISNULL(CAST(REPLACE(P.[TOT HABERES], ',', '.') AS FLOAT), 0) - ISNULL(CAST(REPLACE(P.[TOT DESCTOS], ',', '.') AS FLOAT), 0)) AS Liquidez,
                ISNULL(Detalle.NumPagos, 0) AS NumPagos
            FROM dbo.LIC_LICENCIA_ACTUAL L
            INNER JOIN dbo.Personal P ON L.RutFuncionario = P.[RUT EMPLEADO]
            LEFT JOIN (
                SELECT 
                    NumeroLicencia, 
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Descuento' THEN ISNULL(Monto, 0) ELSE 0 END) as MontoDescuento,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) = 'Devolucion' THEN ISNULL(Monto, 0) ELSE 0 END) as MontoDevolucion,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) NOT IN ('Descuento', 'Devolucion') THEN ISNULL(Monto, 0) ELSE 0 END) as MontoSalud,
                    SUM(CASE WHEN RTRIM(ISNULL(concepto, '')) <> 'Devolucion' THEN 1 ELSE 0 END) as NumPagos
                FROM dbo.LIC_DETALLE_PAGO_ACTUAL
                GROUP BY NumeroLicencia
            ) Detalle ON L.NumeroLicencia = Detalle.NumeroLicencia
            WHERE L.Desde >= @Desde AND L.Hasta <= @Hasta
            AND RTRIM(P.VIGENCIA) = 'S'
            ${tipoCondition}
            ${rutCondition}
            ORDER BY L.Desde DESC
        `;

        const result = await reqDb.query(query);
        res.json({ status: 'ok', data: result.recordset });
    } catch (err) {
        console.error("Error en info-gestion/pago-licencias:", err);
        res.status(500).json({ error: "Error al obtener informacion", details: err.message });
    }
});

// Info Gestin - Pago Licencias Detalle
app.get('/api/info-gestion/pago-licencias/detalle', async (req, res) => {
    try {
        const pool = await getConnection();
        const { numeroLicencia } = req.query;
        
        if (!numeroLicencia) return res.status(400).json({ error: 'numeroLicencia requerido' });

        const reqDb = pool.request();
        reqDb.input('NumeroLicencia', sql.NVarChar, numeroLicencia);

        const query = `
            SELECT * 
            FROM dbo.LIC_DETALLE_PAGO_ACTUAL
            WHERE NumeroLicencia = @NumeroLicencia
            ORDER BY FechaDepCtaCte DESC
        `;

        const result = await reqDb.query(query);
        res.json({ status: 'ok', data: result.recordset });
    } catch (err) {
        console.error("Error en info-gestion/pago-licencias/detalle:", err);
        res.status(500).json({ error: "Error al obtener detalle de pagos", details: err.message });
    }
});

// Catch-all para que React Router funcione con URLs directas
app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api/')) {
        res.sendFile('index.html', { root: path.join(__dirname, 'public') });
    } else {
        next();
    }
});

app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});
