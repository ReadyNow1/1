const express = require('express');
const cors    = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());

// ─── БАЗА ДАННЫХ ──────────────────────────────────────────────────────────────
// Railway автоматически даёт DATABASE_URL при добавлении PostgreSQL
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// Создаём таблицу при старте если не существует
async function initDB() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS nicks (
            nick TEXT PRIMARY KEY,
            status TEXT NOT NULL DEFAULT 'queue',
            -- status: 'queue' | 'inprogress' | 'done' | 'blacklist'
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    // Восстанавливаем inprogress → queue при краше/рестарте
    const { rowCount } = await pool.query(
        `UPDATE nicks SET status = 'queue' WHERE status = 'inprogress'`
    );
    if (rowCount > 0) console.log(`Recovered ${rowCount} stuck nicks back to queue`);
    console.log('DB ready');
}

// ─── API ──────────────────────────────────────────────────────────────────────

// Парсер пушит никнейм
app.post('/push', async (req, res) => {
    const { nick } = req.body || {};
    if (!nick || !nick.trim()) return res.send({ ok: false, reason: 'empty' });

    const n = nick.trim().toLowerCase();
    try {
        // INSERT OR IGNORE — если ник уже есть, ничего не делаем
        const result = await pool.query(
            `INSERT INTO nicks (nick, status) VALUES ($1, 'queue')
             ON CONFLICT (nick) DO NOTHING`,
            [n]
        );

        if (result.rowCount === 0) {
            // Ник уже существует — проверяем статус
            const { rows } = await pool.query('SELECT status FROM nicks WHERE nick=$1', [n]);
            const status = rows[0]?.status;
            if (status === 'blacklist') return res.send({ ok: false, reason: 'blacklisted' });
            return res.send({ ok: false, reason: 'duplicate' });
        }

        console.log(`PUSH: ${n}`);
        res.send({ ok: true });
    } catch (e) {
        console.error(e);
        res.status(500).send({ ok: false, reason: 'db_error' });
    }
});

// Воркер берёт никнейм — атомарно, защита от гонки
app.get('/take', async (req, res) => {
    try {
        const { rows } = await pool.query(`
            UPDATE nicks SET status = 'inprogress'
            WHERE nick = (
                SELECT nick FROM nicks
                WHERE status = 'queue'
                ORDER BY created_at ASC
                LIMIT 1
                FOR UPDATE SKIP LOCKED
            )
            RETURNING nick
        `);
        const nick = rows[0]?.nick || null;
        if (nick) console.log(`TAKE: ${nick}`);
        res.send({ nick });
    } catch (e) {
        console.error(e);
        res.status(500).send({ nick: null });
    }
});

// Воркер успешно обработал
app.post('/done', async (req, res) => {
    const { nick } = req.body || {};
    if (!nick) return res.send({ ok: false });

    try {
        await pool.query(
            `UPDATE nicks SET status = 'done' WHERE nick = $1`,
            [nick.trim().toLowerCase()]
        );
        console.log(`DONE: ${nick}`);
        res.send({ ok: true });
    } catch (e) {
        console.error(e);
        res.status(500).send({ ok: false });
    }
});

// Воркер вернул ник (ошибка)
app.post('/return', async (req, res) => {
    const { nick } = req.body || {};
    if (!nick) return res.send({ ok: false });

    try {
        await pool.query(
            `UPDATE nicks SET status = 'queue', created_at = NOW() - INTERVAL '1 year'
             WHERE nick = $1`,
            // created_at в прошлом — чтобы встал первым в очереди
            [nick.trim().toLowerCase()]
        );
        console.log(`RETURN: ${nick}`);
        res.send({ ok: true });
    } catch (e) {
        console.error(e);
        res.status(500).send({ ok: false });
    }
});

// Статистика
app.get('/stats', async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT status, COUNT(*) as count
            FROM nicks GROUP BY status
        `);
        const stats = { queue: 0, inprogress: 0, done: 0, blacklist: 0 };
        for (const row of rows) stats[row.status] = parseInt(row.count);
        res.send(stats);
    } catch (e) {
        res.status(500).send({ error: 'db_error' });
    }
});

// Добавить в чёрный список
app.post('/blacklist', async (req, res) => {
    const { nick } = req.body || {};
    if (!nick) return res.send({ ok: false });

    const n = nick.trim().toLowerCase();
    try {
        await pool.query(
            `INSERT INTO nicks (nick, status) VALUES ($1, 'blacklist')
             ON CONFLICT (nick) DO UPDATE SET status = 'blacklist'`,
            [n]
        );
        console.log(`BLACKLIST: ${n}`);
        res.send({ ok: true });
    } catch (e) {
        res.status(500).send({ ok: false });
    }
});

// Health check для Railway
app.get('/', (req, res) => res.send('OK'));

// ─── СТАРТ ───────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;

initDB()
    .then(() => {
        app.listen(PORT, '0.0.0.0', () => {
            console.log(`Mention server running on port ${PORT}`);
            console.log(`Stats: http://localhost:${PORT}/stats`);
        });
    })
    .catch(err => {
        console.error('DB init failed:', err);
        process.exit(1);
    });
