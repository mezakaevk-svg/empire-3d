const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { Pool } = require("pg");

const app = express();
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const DEMO_MODE = process.env.DEMO_MODE === "true";
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
    })
  : null;

const BUILDINGS = {
  workshop: { name: "Мастерская", baseCost: 500, income: 3, description: "Небольшое производство" },
  factory: { name: "Завод", baseCost: 2500, income: 18, description: "Стабильный выпуск товаров" },
  refinery: { name: "Нефтепереработка", baseCost: 12000, income: 95, description: "Крупное промышленное предприятие" }
};

// Temporary demo storage. Persistent accounts require DATABASE_URL.
const demoPlayers = new Map();

function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN) return null;
  const params = new URLSearchParams(initData || "");
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calculated = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(calculated, "hex"), Buffer.from(hash, "hex"))
    ? JSON.parse(params.get("user") || "null")
    : null;
}

function demoUser(req) {
  if (!DEMO_MODE) return null;
  const id = String(req.get("x-demo-user") || "demo-player");
  if (!demoPlayers.has(id)) {
    demoPlayers.set(id, {
      telegram_id: id, username: "demo_player", first_name: "Игрок",
      balance: 1000, click_power: 1, total_earned: 0,
      buildings: { workshop: 0, factory: 0, refinery: 0 }
    });
  }
  return demoPlayers.get(id);
}

async function getPlayer(req, res, next) {
  try {
    const initData = req.get("x-telegram-init-data") || "";
    const tgUser = verifyTelegramInitData(initData);
    if (tgUser) {
      req.playerId = String(tgUser.id);
      req.tgUser = tgUser;
      return next();
    }
    const demo = demoUser(req);
    if (demo) {
      req.demoPlayer = demo;
      req.playerId = demo.telegram_id;
      return next();
    }
    return res.status(401).json({ error: "Telegram authorization required" });
  } catch (e) { next(e); }
}

async function ensurePlayer(req) {
  if (req.demoPlayer) return req.demoPlayer;
  const u = req.tgUser;
  await pool.query(
    `INSERT INTO players (telegram_id, username, first_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (telegram_id) DO UPDATE SET
       username = EXCLUDED.username, first_name = EXCLUDED.first_name, updated_at = NOW()`,
    [req.playerId, u.username || null, u.first_name || "Игрок"]
  );
  const p = (await pool.query("SELECT * FROM players WHERE telegram_id = $1", [req.playerId])).rows[0];
  const b = (await pool.query("SELECT building_key, level FROM player_buildings WHERE telegram_id = $1", [req.playerId])).rows;
  p.buildings = Object.fromEntries(Object.keys(BUILDINGS).map(k => [k, 0]));
  b.forEach(x => p.buildings[x.building_key] = x.level);
  return p;
}

function snapshot(p) {
  const incomePerSecond = Object.entries(p.buildings || {}).reduce((sum, [key, level]) =>
    sum + (BUILDINGS[key]?.income || 0) * level, 0);
  return {
    player: { id: String(p.telegram_id), name: p.first_name || "Игрок", username: p.username || null },
    balance: Number(p.balance),
    clickPower: Number(p.click_power),
    totalEarned: Number(p.total_earned),
    incomePerSecond,
    buildings: Object.entries(BUILDINGS).map(([key, b]) => ({
      key, name: b.name, description: b.description,
      level: p.buildings?.[key] || 0,
      income: b.income,
      cost: Math.floor(b.baseCost * Math.pow(1.65, p.buildings?.[key] || 0))
    }))
  };
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "EMPIRE 3D" }));

app.get("/api/state", getPlayer, async (req, res, next) => {
  try {
    if (!pool && !req.demoPlayer) return res.status(503).json({ error: "Database is not configured" });
    const p = await ensurePlayer(req);
    res.json(snapshot(p));
  } catch (e) { next(e); }
});

app.post("/api/tap", getPlayer, async (req, res, next) => {
  try {
    if (!pool && !req.demoPlayer) return res.status(503).json({ error: "Database is not configured" });
    const p = await ensurePlayer(req);
    const gain = Math.max(1, Math.min(1000000, Number(p.click_power) || 1));
    if (req.demoPlayer) {
      p.balance += gain; p.total_earned += gain;
      return res.json(snapshot(p));
    }
    const result = await pool.query(
      `UPDATE players SET balance = balance + $1, total_earned = total_earned + $1,
       updated_at = NOW() WHERE telegram_id = $2 RETURNING *`, [gain, req.playerId]);
    const fresh = result.rows[0];
    const b = (await pool.query("SELECT building_key, level FROM player_buildings WHERE telegram_id = $1", [req.playerId])).rows;
    fresh.buildings = Object.fromEntries(Object.keys(BUILDINGS).map(k => [k, 0]));
    b.forEach(x => fresh.buildings[x.building_key] = x.level);
    res.json(snapshot(fresh));
  } catch (e) { next(e); }
});

app.post("/api/build", getPlayer, async (req, res, next) => {
  try {
    if (!pool && !req.demoPlayer) return res.status(503).json({ error: "Database is not configured" });
    const key = String(req.body.key || "");
    if (!BUILDINGS[key]) return res.status(400).json({ error: "Unknown building" });
    const p = await ensurePlayer(req);
    const level = p.buildings?.[key] || 0;
    const cost = Math.floor(BUILDINGS[key].baseCost * Math.pow(1.65, level));
    if (Number(p.balance) < cost) return res.status(400).json({ error: "Недостаточно денег" });

    if (req.demoPlayer) {
      p.balance -= cost; p.buildings[key] = level + 1;
      return res.json(snapshot(p));
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = (await client.query("SELECT balance FROM players WHERE telegram_id = $1 FOR UPDATE", [req.playerId])).rows[0];
      if (Number(locked.balance) < cost) throw new Error("Недостаточно денег");
      await client.query("UPDATE players SET balance = balance - $1, updated_at = NOW() WHERE telegram_id = $2", [cost, req.playerId]);
      await client.query(
        `INSERT INTO player_buildings (telegram_id, building_key, level)
         VALUES ($1, $2, 1)
         ON CONFLICT (telegram_id, building_key)
         DO UPDATE SET level = player_buildings.level + 1`,
        [req.playerId, key]
      );
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; }
    finally { client.release(); }
    const fresh = await ensurePlayer(req);
    res.json(snapshot(fresh));
  } catch (e) { next(e); }
});

// Public city preview: only public profile fields and aggregate business levels.
app.get("/api/city/:id", getPlayer, async (req, res, next) => {
  try {
    if (!pool) return res.status(503).json({ error: "Public cities require PostgreSQL" });
    const p = (await pool.query(
      "SELECT telegram_id, username, first_name FROM players WHERE telegram_id = $1", [req.params.id]
    )).rows[0];
    if (!p) return res.status(404).json({ error: "Город не найден" });
    const buildings = (await pool.query(
      "SELECT building_key, level FROM player_buildings WHERE telegram_id = $1", [req.params.id]
    )).rows;
    res.json({ player: { id: String(p.telegram_id), name: p.first_name, username: p.username },
      buildings: buildings.map(x => ({ key: x.building_key, level: x.level })) });
  } catch (e) { next(e); }
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Внутренняя ошибка сервера" });
});

app.listen(PORT, () => console.log(`EMPIRE 3D listening on ${PORT}`));