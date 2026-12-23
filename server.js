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
      ssl: process.env.DATABASE_URL.includes("localhost")
        ? false
        : { rejectUnauthorized: false }
    })
  : null;

const BUILDINGS = {
  workshop: {
    name: "Мастерская",
    baseCost: 500,
    income: 3,
    description: "Небольшое производство"
  },
  factory: {
    name: "Завод",
    baseCost: 2500,
    income: 18,
    description: "Стабильный выпуск товаров"
  },
  refinery: {
    name: "Нефтепереработка",
    baseCost: 12000,
    income: 95,
    description: "Крупное промышленное предприятие"
  }
};

const demoPlayers = new Map();
const demoTapBatches = new Map();

let tapTableReady = null;

async function initializeDatabase() {
  if (!pool) {
    if (!DEMO_MODE) {
      throw new Error("DATABASE_URL is not configured. Add it in Render Environment.");
    }
    console.log("Database skipped: DEMO_MODE is enabled.");
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS players (
      telegram_id BIGINT PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      balance BIGINT NOT NULL DEFAULT 1000,
      click_power BIGINT NOT NULL DEFAULT 1,
      total_earned BIGINT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS player_buildings (
      telegram_id BIGINT NOT NULL REFERENCES players(telegram_id) ON DELETE CASCADE,
      building_key TEXT NOT NULL,
      level INTEGER NOT NULL DEFAULT 0,
      purchased_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (telegram_id, building_key)
    );

    ALTER TABLE players
      ADD COLUMN IF NOT EXISTS last_income_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

    CREATE INDEX IF NOT EXISTS players_balance_idx
      ON players(balance DESC);

    CREATE TABLE IF NOT EXISTS tap_batches (
      telegram_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      tap_count INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (telegram_id, request_id)
    );

    CREATE TABLE IF NOT EXISTS friend_requests (
      id BIGSERIAL PRIMARY KEY,
      sender_id BIGINT NOT NULL REFERENCES players(telegram_id) ON DELETE CASCADE,
      receiver_id BIGINT NOT NULL REFERENCES players(telegram_id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'accepted', 'rejected', 'removed')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      responded_at TIMESTAMPTZ,
      CONSTRAINT friend_requests_no_self CHECK (sender_id <> receiver_id),
      CONSTRAINT friend_requests_unique_pair UNIQUE (sender_id, receiver_id)
    );

    CREATE INDEX IF NOT EXISTS friend_requests_receiver_status_idx
      ON friend_requests(receiver_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS friend_requests_sender_status_idx
      ON friend_requests(sender_id, status, created_at DESC);
  `);

  tapTableReady = Promise.resolve();
  console.log("Database tables are ready.");
}

async function ensureTapTable() {
  if (!pool) return;
  if (!tapTableReady) {
    tapTableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS tap_batches (
        telegram_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        tap_count INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (telegram_id, request_id)
      )
    `).catch(error => {
      tapTableReady = null;
      throw error;
    });
  }
  await tapTableReady;
}

function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN) return null;

  const params = new URLSearchParams(initData || "");
  const hash = params.get("hash");

  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;

  params.delete("hash");

  const authDate = Number(params.get("auth_date") || 0);

  if (
    !authDate ||
    Math.abs(Date.now() / 1000 - authDate) > 86400
  ) {
    return null;
  }

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const calculated = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  const valid = crypto.timingSafeEqual(
    Buffer.from(calculated, "hex"),
    Buffer.from(hash, "hex")
  );

  return valid
    ? JSON.parse(params.get("user") || "null")
    : null;
}

function demoUser(req) {
  if (!DEMO_MODE) return null;

  const id = String(req.get("x-demo-user") || "demo-player");

  if (!demoPlayers.has(id)) {
    demoPlayers.set(id, {
      telegram_id: id,
      username: "demo_player",
      first_name: "Игрок",
      balance: 1000,
      click_power: 1,
      total_earned: 0,
      buildings: {
        workshop: 0,
        factory: 0,
        refinery: 0
      }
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

    return res.status(401).json({
      error: "Telegram authorization required"
    });
  } catch (e) {
    next(e);
  }
}

async function ensurePlayer(req) {
  if (req.demoPlayer) return req.demoPlayer;

  const u = req.tgUser;

  await pool.query(
    `INSERT INTO players (telegram_id, username, first_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (telegram_id) DO UPDATE SET
       username = EXCLUDED.username,
       first_name = EXCLUDED.first_name,
       updated_at = NOW()`,
    [
      req.playerId,
      u.username || null,
      u.first_name || "Игрок"
    ]
  );

  const p = (
    await pool.query(
      "SELECT * FROM players WHERE telegram_id = $1",
      [req.playerId]
    )
  ).rows[0];

  const buildings = (
    await pool.query(
      "SELECT building_key, level FROM player_buildings WHERE telegram_id = $1",
      [req.playerId]
    )
  ).rows;

  p.buildings = Object.fromEntries(
    Object.keys(BUILDINGS).map(key => [key, 0])
  );

  buildings.forEach(item => {
    p.buildings[item.building_key] = item.level;
  });

  return p;
}

function snapshot(p) {
  const incomePerSecond = Object.entries(p.buildings || {})
    .reduce((sum, [key, level]) => {
      return sum + (BUILDINGS[key]?.income || 0) * level;
    }, 0);

  return {
    player: {
      id: String(p.telegram_id),
      name: p.first_name || "Игрок",
      username: p.username || null
    },
    balance: Number(p.balance),
    clickPower: Number(p.click_power),
    totalEarned: Number(p.total_earned),
    incomePerSecond,
    buildings: Object.entries(BUILDINGS).map(([key, building]) => ({
      key,
      name: building.name,
      description: building.description,
      level: p.buildings?.[key] || 0,
      income: building.income,
      cost: Math.floor(
        building.baseCost *
        Math.pow(1.65, p.buildings?.[key] || 0)
      )
    }))
  };
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "EMPIRE 3D"
  });
});

app.get("/api/state", getPlayer, async (req, res, next) => {
  try {
    if (!pool && !req.demoPlayer) {
      return res.status(503).json({
        error: "Database is not configured"
      });
    }

    let player = await ensurePlayer(req);
    const incomePerSecond = Object.entries(player.buildings || {})
      .reduce((sum, [key, level]) => sum + (BUILDINGS[key]?.income || 0) * level, 0);

    if (!req.demoPlayer) {
      await pool.query(
        `UPDATE players
         SET balance = balance + FLOOR(LEAST(86400, GREATEST(0, EXTRACT(EPOCH FROM (NOW() - last_income_at)))) * $1)::bigint,
             total_earned = total_earned + FLOOR(LEAST(86400, GREATEST(0, EXTRACT(EPOCH FROM (NOW() - last_income_at)))) * $1)::bigint,
             last_income_at = NOW(),
             updated_at = NOW()
         WHERE telegram_id = $2`,
        [incomePerSecond, req.playerId]
      );
      player = await ensurePlayer(req);
    } else {
      const now = Date.now();
      const elapsed = Math.min(86400, Math.max(0, (now - Number(req.demoPlayer.last_income_at || now)) / 1000));
      const earned = Math.floor(elapsed * incomePerSecond);
      req.demoPlayer.balance += earned;
      req.demoPlayer.total_earned += earned;
      req.demoPlayer.last_income_at = now;
      player = req.demoPlayer;
    }
    res.json(snapshot(player));
  } catch (e) {
    next(e);
  }
});

/*
 * Пакетное начисление монет.
 * Один запрос может содержать до 1000 нажатий.
 * requestId защищает от повторного начисления при повторной отправке.
 */
app.post("/api/tap", getPlayer, async (req, res, next) => {
  try {
    if (!pool && !req.demoPlayer) {
      return res.status(503).json({
        error: "Database is not configured"
      });
    }

    const count = Number(req.body?.count ?? 1);
    const requestId = String(req.body?.requestId || "");

    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 1000
    ) {
      return res.status(400).json({
        error: "Некорректное количество нажатий"
      });
    }

    if (
      requestId.length < 8 ||
      requestId.length > 100 ||
      !/^[a-zA-Z0-9_-]+$/.test(requestId)
    ) {
      return res.status(400).json({
        error: "Некорректный идентификатор операции"
      });
    }

    const player = await ensurePlayer(req);
    const gain = Math.max(
      1,
      Math.min(1000000, Number(player.click_power) || 1)
    );

    if (req.demoPlayer) {
      let processed = demoTapBatches.get(req.playerId);

      if (!processed) {
        processed = new Set();
        demoTapBatches.set(req.playerId, processed);
      }

      if (!processed.has(requestId)) {
        player.balance += gain * count;
        player.total_earned += gain * count;
        processed.add(requestId);
      }

      return res.json(snapshot(player));
    }

    await ensureTapTable();

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const inserted = await client.query(
        `INSERT INTO tap_batches
           (telegram_id, request_id, tap_count)
         VALUES ($1, $2, $3)
         ON CONFLICT (telegram_id, request_id) DO NOTHING
         RETURNING request_id`,
        [req.playerId, requestId, count]
      );

      if (inserted.rowCount > 0) {
        const totalGain = gain * count;

        await client.query(
          `UPDATE players
           SET balance = balance + $1,
               total_earned = total_earned + $1,
               updated_at = NOW()
           WHERE telegram_id = $2`,
          [totalGain, req.playerId]
        );
      }

      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }

    const freshPlayer = await ensurePlayer(req);
    res.json(snapshot(freshPlayer));
  } catch (e) {
    next(e);
  }
});

app.post("/api/build", getPlayer, async (req, res, next) => {
  try {
    if (!pool && !req.demoPlayer) {
      return res.status(503).json({
        error: "Database is not configured"
      });
    }

    const key = String(req.body?.key || "");

    if (!BUILDINGS[key]) {
      return res.status(400).json({
        error: "Unknown building"
      });
    }

    const player = await ensurePlayer(req);
    const level = player.buildings?.[key] || 0;

    const cost = Math.floor(
      BUILDINGS[key].baseCost * Math.pow(1.65, level)
    );

    if (Number(player.balance) < cost) {
      return res.status(400).json({
        error: "Недостаточно денег"
      });
    }

    if (req.demoPlayer) {
      player.balance -= cost;
      player.buildings[key] = level + 1;
      return res.json(snapshot(player));
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const locked = (
        await client.query(
          "SELECT balance FROM players WHERE telegram_id = $1 FOR UPDATE",
          [req.playerId]
        )
      ).rows[0];

      if (!locked || Number(locked.balance) < cost) {
        throw new Error("Недостаточно денег");
      }

      await client.query(
        `UPDATE players
         SET balance = balance - $1,
             updated_at = NOW()
         WHERE telegram_id = $2`,
        [cost, req.playerId]
      );

      await client.query(
        `INSERT INTO player_buildings
           (telegram_id, building_key, level)
         VALUES ($1, $2, 1)
         ON CONFLICT (telegram_id, building_key)
         DO UPDATE SET level = player_buildings.level + 1`,
        [req.playerId, key]
      );

      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }

    if (!req.demoPlayer) {
      await pool.query("UPDATE players SET last_income_at = NOW() WHERE telegram_id = $1", [req.playerId]);
    } else {
      req.demoPlayer.last_income_at = Date.now();
    }
    const freshPlayer = await ensurePlayer(req);
    res.json(snapshot(freshPlayer));
  } catch (e) {
    next(e);
  }
});

app.get("/api/city/:id", getPlayer, async (req, res, next) => {
  try {
    if (!pool) {
      return res.status(503).json({ error: "Поиск игроков доступен после подключения PostgreSQL" });
    }

    const searchTerm = String(req.params.id || "").trim().replace(/^@/, "");
    if (!/^[a-zA-Z0-9_]{3,32}$/.test(searchTerm) && !/^\d{5,20}$/.test(searchTerm)) {
      return res.status(400).json({ error: "Введи корректный @username или Telegram ID" });
    }

    const player = (
      await pool.query(
        /^\d+$/.test(searchTerm)
          ? "SELECT telegram_id, username, first_name, balance, total_earned, created_at FROM players WHERE telegram_id = $1"
          : "SELECT telegram_id, username, first_name, balance, total_earned, created_at FROM players WHERE LOWER(username) = LOWER($1)",
        [searchTerm]
      )
    ).rows[0];

    if (!player) return res.status(404).json({ error: "Игрок не найден. Он должен хотя бы один раз открыть игру." });

    const rows = (
      await pool.query(
        "SELECT building_key, level FROM player_buildings WHERE telegram_id = $1",
        [player.telegram_id]
      )
    ).rows;

    const levels = Object.fromEntries(Object.keys(BUILDINGS).map(key => [key, 0]));
    rows.forEach(item => { if (BUILDINGS[item.building_key]) levels[item.building_key] = Number(item.level); });
    const buildings = Object.entries(BUILDINGS).map(([key, item]) => ({
      key, name: item.name, description: item.description,
      level: levels[key], income: item.income
    }));
    const totalBuildings = buildings.reduce((sum, item) => sum + item.level, 0);
    const incomePerSecond = buildings.reduce((sum, item) => sum + item.level * item.income, 0);
    const totalEarned = Number(player.total_earned || 0);
    const level = Math.max(1, Math.floor(Math.sqrt(totalEarned / 1000)) + 1);

    res.json({
      player: {
        id: String(player.telegram_id),
        name: player.first_name || "Игрок",
        username: player.username || null,
        joinedAt: player.created_at
      },
      stats: {
        totalEarned,
        incomePerSecond,
        totalBuildings,
        level,
        cityValue: buildings.reduce((sum, item) => sum + item.level * (BUILDINGS[item.key].baseCost), 0)
      },
      buildings
    });
  } catch (e) { next(e); }
});

app.get("/api/profile", getPlayer, async (req, res, next) => {
  try {
    const player = await ensurePlayer(req);
    const buildings = Object.values(player.buildings || {}).reduce((sum, level) => sum + Number(level || 0), 0);
    const totalEarned = Number(player.total_earned || 0);
    let rank = null;
    if (pool) {
      const result = await pool.query(
        "SELECT COUNT(*)::int + 1 AS rank FROM players WHERE total_earned > $1",
        [totalEarned]
      );
      rank = result.rows[0].rank;
    }
    res.json({
      player: { id: String(player.telegram_id), name: player.first_name || "Игрок", username: player.username || null },
      stats: {
        balance: Number(player.balance),
        totalEarned,
        incomePerSecond: Object.entries(player.buildings || {}).reduce((sum, [key, level]) => sum + (BUILDINGS[key]?.income || 0) * Number(level || 0), 0),
        totalBuildings: buildings,
        level: Math.max(1, Math.floor(Math.sqrt(totalEarned / 1000)) + 1),
        rank
      }
    });
  } catch (e) { next(e); }
});

app.get("/api/leaderboard", getPlayer, async (req, res, next) => {
  try {
    if (!pool) {
      const demo = req.demoPlayer || await ensurePlayer(req);
      return res.json({ players: [{
        id: String(demo.telegram_id), name: demo.first_name || "Игрок",
        username: demo.username || null, totalEarned: Number(demo.total_earned || 0),
        balance: Number(demo.balance || 0),
        buildingCount: Object.values(demo.buildings || {}).reduce((sum, n) => sum + Number(n || 0), 0)
      }], demo: true });
    }

    await ensurePlayer(req);
    const result = await pool.query(`
      SELECT p.telegram_id, p.username, p.first_name, p.total_earned, p.balance,
             COALESCE(SUM(b.level), 0)::int AS building_count
      FROM players p
      LEFT JOIN player_buildings b ON b.telegram_id = p.telegram_id
      GROUP BY p.telegram_id
      ORDER BY p.total_earned DESC, p.balance DESC, p.telegram_id ASC
      LIMIT 50
    `);
    res.json({
      players: result.rows.map((p, index) => ({
        rank: index + 1,
        id: String(p.telegram_id),
        name: p.first_name || "Игрок",
        username: p.username || null,
        totalEarned: Number(p.total_earned || 0),
        balance: Number(p.balance || 0),
        buildingCount: Number(p.building_count || 0)
      }))
    });
  } catch (e) { next(e); }
});

// Друзья: заявки, принятие/отклонение и список друзей.
app.get("/api/friends", getPlayer, async (req, res, next) => {
  try {
    if (!pool || req.demoPlayer) return res.json({ friends: [], incoming: [], outgoing: [], demo: true });
    await ensurePlayer(req);

    const [friends, incoming, outgoing] = await Promise.all([
      pool.query(`
        SELECT p.telegram_id, p.username, p.first_name, p.total_earned
        FROM friend_requests f
        JOIN players p ON p.telegram_id = CASE
          WHEN f.sender_id = $1 THEN f.receiver_id ELSE f.sender_id END
        WHERE (f.sender_id = $1 OR f.receiver_id = $1)
          AND f.status = 'accepted'
        ORDER BY p.total_earned DESC, p.first_name ASC
      `, [req.playerId]),
      pool.query(`
        SELECT f.id, f.created_at, p.telegram_id, p.username, p.first_name, p.total_earned
        FROM friend_requests f
        JOIN players p ON p.telegram_id = f.sender_id
        WHERE f.receiver_id = $1 AND f.status = 'pending'
        ORDER BY f.created_at DESC
      `, [req.playerId]),
      pool.query(`
        SELECT f.id, f.created_at, p.telegram_id, p.username, p.first_name, p.total_earned
        FROM friend_requests f
        JOIN players p ON p.telegram_id = f.receiver_id
        WHERE f.sender_id = $1 AND f.status = 'pending'
        ORDER BY f.created_at DESC
      `, [req.playerId])
    ]);

    const format = p => ({
      id: String(p.telegram_id),
      username: p.username || null,
      name: p.first_name || "Игрок",
      totalEarned: Number(p.total_earned || 0)
    });
    res.json({
      friends: friends.rows.map(format),
      incoming: incoming.rows.map(p => ({ requestId: String(p.id), createdAt: p.created_at, ...format(p) })),
      outgoing: outgoing.rows.map(p => ({ requestId: String(p.id), createdAt: p.created_at, ...format(p) }))
    });
  } catch (e) { next(e); }
});

app.post("/api/friends/request", getPlayer, async (req, res, next) => {
  try {
    if (!pool || req.demoPlayer) {
      return res.status(400).json({ error: "Заявки в друзья доступны через Telegram-аккаунт." });
    }
    const targetId = String(req.body?.playerId || "").trim();
    if (!/^\d{5,20}$/.test(targetId)) {
      return res.status(400).json({ error: "Некорректный Telegram ID игрока." });
    }
    if (targetId === String(req.playerId)) {
      return res.status(400).json({ error: "Нельзя добавить самого себя." });
    }

    await ensurePlayer(req);
    const target = await pool.query(
      "SELECT telegram_id FROM players WHERE telegram_id = $1",
      [targetId]
    );
    if (!target.rowCount) {
      return res.status(404).json({ error: "Игрок не найден. Он должен хотя бы раз открыть игру." });
    }

    const reverse = await pool.query(
      "SELECT id, status FROM friend_requests WHERE sender_id = $1 AND receiver_id = $2",
      [targetId, req.playerId]
    );
    if (reverse.rows[0]?.status === "pending") {
      await pool.query(
        "UPDATE friend_requests SET status = 'accepted', responded_at = NOW() WHERE id = $1",
        [reverse.rows[0].id]
      );
      return res.json({ ok: true, message: "Заявка уже была от этого игрока — вы теперь друзья!" });
    }
    if (reverse.rows[0]?.status === "accepted") {
      return res.status(409).json({ error: "Вы уже друзья." });
    }

    const existing = await pool.query(
      "SELECT id, status FROM friend_requests WHERE sender_id = $1 AND receiver_id = $2",
      [req.playerId, targetId]
    );
    if (existing.rows[0]?.status === "pending") {
      return res.status(409).json({ error: "Заявка уже отправлена." });
    }
    if (existing.rows[0]?.status === "accepted") {
      return res.status(409).json({ error: "Вы уже друзья." });
    }

    await pool.query(`
      INSERT INTO friend_requests (sender_id, receiver_id, status, created_at, responded_at)
      VALUES ($1, $2, 'pending', NOW(), NULL)
      ON CONFLICT (sender_id, receiver_id)
      DO UPDATE SET status = 'pending', created_at = NOW(), responded_at = NULL
    `, [req.playerId, targetId]);

    res.json({ ok: true, message: "Заявка в друзья отправлена!" });
  } catch (e) { next(e); }
});

app.post("/api/friends/:requestId/respond", getPlayer, async (req, res, next) => {
  try {
    if (!pool || req.demoPlayer) {
      return res.status(400).json({ error: "Заявки в друзья доступны через Telegram-аккаунт." });
    }
    const requestId = String(req.params.requestId || "");
    const action = String(req.body?.action || "");
    if (!/^\d+$/.test(requestId) || !["accept", "reject"].includes(action)) {
      return res.status(400).json({ error: "Некорректное действие с заявкой." });
    }

    const status = action === "accept" ? "accepted" : "rejected";
    const updated = await pool.query(`
      UPDATE friend_requests
      SET status = $1, responded_at = NOW()
      WHERE id = $2 AND receiver_id = $3 AND status = 'pending'
      RETURNING id
    `, [status, requestId, req.playerId]);
    if (!updated.rowCount) {
      return res.status(404).json({ error: "Заявка не найдена или уже обработана." });
    }
    res.json({ ok: true, message: action === "accept" ? "Теперь вы друзья!" : "Заявка отклонена." });
  } catch (e) { next(e); }
});

app.delete("/api/friends/:friendId", getPlayer, async (req, res, next) => {
  try {
    if (!pool || req.demoPlayer) {
      return res.status(400).json({ error: "Управление друзьями доступно через Telegram-аккаунт." });
    }
    const friendId = String(req.params.friendId || "");
    if (!/^\d{5,20}$/.test(friendId)) {
      return res.status(400).json({ error: "Некорректный ID игрока." });
    }
    const result = await pool.query(`
      UPDATE friend_requests
      SET status = 'removed', responded_at = NOW()
      WHERE status = 'accepted'
        AND ((sender_id = $1 AND receiver_id = $2)
          OR (sender_id = $2 AND receiver_id = $1))
      RETURNING id
    `, [req.playerId, friendId]);
    if (!result.rowCount) return res.status(404).json({ error: "Этот игрок не найден в списке друзей." });
    res.json({ ok: true, message: "Игрок удалён из друзей." });
  } catch (e) { next(e); }
});

app.use((err, _req, res, _next) => {
  console.error(err);

  res.status(500).json({
    error: "Внутренняя ошибка сервера"
  });
});


// Telegram bot: /start sends the welcome image and a button to open the Mini App.
const WEBAPP_URL = process.env.WEBAPP_URL || "https://empire-3d.onrender.com";
const WELCOME_IMAGE_URL = `${process.env.WELCOME_IMAGE_URL || `${WEBAPP_URL}/empire-assistant.jpg`}?v=3`;

async function telegramApi(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!data.ok) throw new Error(data.description || `Telegram API ${method} failed`);
  return data.result;
}

async function handleTelegramUpdate(update) {
  const message = update.message;
  if (!message?.text || !message.chat?.id) return;
  const command = message.text.trim().split(/\s+/, 1)[0].split("@")[0].toLowerCase();
  if (command !== "/start") return;

  const chatId = message.chat.id;
  const keyboard = {
    inline_keyboard: [[{
      text: "🎮 Играть в EMPIRE 3D",
      web_app: { url: WEBAPP_URL }
    }]]
  };
  const caption = "👑 Добро пожаловать в EMPIRE 3D!\n\nГотов построить свой город и стать настоящим императором? 🚀\n\n✨ Собирай ресурсы, развивай бизнес, играй с друзьями и поднимай свою империю на новый уровень!";

  await telegramApi("sendPhoto", {
    chat_id: chatId,
    photo: WELCOME_IMAGE_URL,
    caption,
    reply_markup: keyboard
  });
}

async function telegramBotLoop() {
  if (!BOT_TOKEN) {
    console.log("Telegram bot disabled: BOT_TOKEN is not configured");
    return;
  }

  let offset = 0;
  try {
    await telegramApi("deleteWebhook", { drop_pending_updates: false });
    console.log("Telegram bot polling started");
  } catch (error) {
    console.error("Telegram bot initialization failed:", error.message);
    return;
  }

  while (true) {
    try {
      const updates = await telegramApi("getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: ["message"]
      });
      for (const update of updates) {
        offset = update.update_id + 1;
        try {
          await handleTelegramUpdate(update);
        } catch (error) {
          console.error("Telegram update failed:", error.message);
        }
      }
    } catch (error) {
      console.error("Telegram polling error:", error.message);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}

async function startServer() {
  try {
    await initializeDatabase();

    app.listen(PORT, () => {
      console.log(`EMPIRE 3D listening on ${PORT}`);
    });

    telegramBotLoop();
  } catch (error) {
    console.error("EMPIRE 3D startup failed:", error);
    process.exit(1);
  }
}

startServer();