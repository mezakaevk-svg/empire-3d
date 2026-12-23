let THREE = null;

// Three.js загружается отдельно: если CDN временно недоступен,
// интерфейс и кликер всё равно должны запускаться.
try {
  THREE = await import("https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js");
} catch (primaryError) {
  console.warn("Основной источник Three.js недоступен:", primaryError);
  try {
    THREE = await import("https://unpkg.com/three@0.170.0/build/three.module.js");
  } catch (fallbackError) {
    console.error("Не удалось загрузить Three.js:", fallbackError);
  }
}

const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

const demoMode = !tg?.initData;

const headers = demoMode
  ? { "x-demo-user": "demo-player" }
  : { "x-telegram-init-data": tg.initData };

let state = null;
let toastTimer;

const $ = id => document.getElementById(id);

function money(n) {
  return Math.floor(Number(n) || 0).toLocaleString("ru-RU");
}

function toast(message) {
  const el = $("toast");
  if (!el) return;

  el.textContent = message;
  el.classList.add("show");

  clearTimeout(toastTimer);

  toastTimer = setTimeout(() => {
    el.classList.remove("show");
  }, 1800);
}

async function api(url, method = "GET", body) {
  const res = await fetch(url, {
    method,
    headers: {
      ...headers,
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });

  const data = await res.json();

  if (!res.ok) {
    throw new Error(data.error || "Ошибка сервера");
  }

  return data;
}

function renderStats() {
  if (!state) return;

  $("balance").textContent = money(state.balance);
  $("income").textContent = money(state.incomePerSecond);
  $("tap-power").textContent = `+${money(state.clickPower)}`;
  updateProfile();
}

function render() {
  if (!state) return;

  renderStats();
  updateProfile();

  const icons = {
    workshop: "🏭",
    factory: "🏗️",
    refinery: "🛢️"
  };

  $("buildings").innerHTML = state.buildings.map(b => `
    <div class="building">
      <div class="emoji">${icons[b.key] || "🏢"}</div>
      <div class="info">
        <strong>${b.name} · ур. ${b.level}</strong>
        <small>+${money(b.income)} монет/сек · ${b.description}</small>
      </div>
      <button data-buy="${b.key}" ${state.balance < b.cost ? "disabled" : ""}>
        Купить<br>${money(b.cost)}
      </button>
    </div>
  `).join("");

  $("buildings").querySelectorAll("[data-buy]").forEach(btn => {
    btn.addEventListener("click", () => buy(btn.dataset.buy));
  });
}

async function refresh() {
  state = await api("/api/state");
  render();
}

/*
 * Быстрые клики складываются в очередь.
 * На сервер отправляется не каждый клик, а одна пачка.
 */
let queuedTaps = 0;
let pendingTapBatch = null;
let tapSending = false;
let tapRetryTimer = null;
let retryDelay = 1000;

function makeRequestId() {
  if (window.crypto?.randomUUID) {
    return window.crypto.randomUUID().replace(/-/g, "");
  }

  return (
    Date.now().toString(36) +
    Math.random().toString(36).slice(2) +
    Math.random().toString(36).slice(2)
  );
}

function tap() {
  queuedTaps += 1;

  // Счётчик кликов не заставляет перерисовывать весь город.
  pumpTapQueue();
}

async function pumpTapQueue() {
  if (tapSending) return;

  if (tapRetryTimer) {
    clearTimeout(tapRetryTimer);
    tapRetryTimer = null;
  }

  if (!pendingTapBatch) {
    if (queuedTaps <= 0) return;

    const count = Math.min(queuedTaps, 1000);
    queuedTaps -= count;

    pendingTapBatch = {
      count,
      requestId: makeRequestId()
    };
  }

  tapSending = true;

  try {
    const result = await api("/api/tap", "POST", {
      count: pendingTapBatch.count,
      requestId: pendingTapBatch.requestId
    });

    state = result;
    pendingTapBatch = null;
    retryDelay = 1000;

    // Обновляем только цифры, не перестраиваем список зданий.
    renderStats();

  } catch (e) {
    // Оставляем ту же пачку и тот же ID.
    // Если сервер уже начислил монеты, повтор не начислит их снова.
    console.error("Ошибка отправки кликов:", e);

    toast("Соединение прервалось. Сохраняю клики…");

    tapRetryTimer = setTimeout(() => {
      tapRetryTimer = null;
      pumpTapQueue();
    }, retryDelay);

    retryDelay = Math.min(retryDelay * 2, 10000);

  } finally {
    tapSending = false;

    if (!pendingTapBatch && queuedTaps > 0) {
      // Даём браузеру возможность обновить экран между пачками.
      setTimeout(pumpTapQueue, 0);
    }
  }
}

async function buy(key) {
  try {
    const result = await api("/api/build", "POST", { key });

    state = result;
    render();
    toast("Предприятие улучшено!");

    rebuildCity();

  } catch (e) {
    toast(e.message);
  }
}

$("tap").addEventListener("click", tap);

let activeTab = "city";
let viewedCity = null;
let profileRank = null;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
  })[char]);
}

async function loadProfileDetails() {
  try {
    const data = await api("/api/profile");
    profileRank = data.stats?.rank || null;
    updateProfile();
  } catch (error) {
    console.warn("Профиль загружен без рейтинга:", error);
  }
}

async function loadLeaderboard() {
  const box = $("leaderboard");
  if (!box) return;
  box.innerHTML = '<div class="inline-result">Загружаем рейтинг империй…</div>';
  try {
    const data = await api("/api/leaderboard");
    if (!data.players?.length) {
      box.innerHTML = '<div class="inline-result">Пока игроков нет. Пригласи друзей открыть игру!</div>';
      return;
    }
    box.innerHTML = data.players.map(p => `
      <div class="leader-row">
        <div class="leader-rank">${p.rank ? "#" + p.rank : "★"}</div>
        <div class="leader-name">
          <strong>${escapeHtml(p.name)}${p.username ? " · @" + escapeHtml(p.username) : ""}</strong>
          <small>${money(p.totalEarned)} заработано · предприятий: ${Number(p.buildingCount || 0)}</small>
        </div>
        <button class="leader-open" type="button" data-visit-player="${escapeHtml(p.username || p.id)}">Город</button>
      </div>`).join("");
    box.querySelectorAll("[data-visit-player]").forEach(button => {
      button.addEventListener("click", () => openPlayerCity(button.dataset.visitPlayer));
    });
  } catch (error) {
    box.innerHTML = '<div class="inline-result">' + escapeHtml(error.message) + '</div>';
  }
}

async function loadFriends() {
  const requestsBox = $("friend-requests");
  const friendsBox = $("friends-list");
  if (!requestsBox || !friendsBox) return;
  requestsBox.innerHTML = '<div class="inline-result">Загружаем заявки…</div>';
  friendsBox.innerHTML = '<div class="inline-result">Загружаем друзей…</div>';
  try {
    const data = await api("/api/friends");
    const incoming = data.incoming || [];
    const outgoing = data.outgoing || [];
    const friends = data.friends || [];

    requestsBox.innerHTML = incoming.length || outgoing.length
      ? [
          ...incoming.map(p => `
            <div class="friend-row">
              <div class="friend-person"><strong>${escapeHtml(p.name)}${p.username ? " · @" + escapeHtml(p.username) : ""}</strong><small>Хочет добавить тебя в друзья</small></div>
              <div class="friend-actions"><button type="button" data-friend-accept="${escapeHtml(p.requestId)}">Принять</button><button type="button" class="secondary" data-friend-reject="${escapeHtml(p.requestId)}">Отклонить</button></div>
            </div>`).join(""),
          ...outgoing.map(p => `
            <div class="friend-row">
              <div class="friend-person"><strong>${escapeHtml(p.name)}${p.username ? " · @" + escapeHtml(p.username) : ""}</strong><small>Заявка отправлена · ожидает ответа</small></div>
              <span class="friend-pending">Ожидание</span>
            </div>`).join("")
        ].join("")
      : '<div class="inline-result">Новых заявок пока нет.</div>';

    friendsBox.innerHTML = friends.length
      ? friends.map(p => `
          <div class="friend-row">
            <div class="friend-person"><strong>${escapeHtml(p.name)}${p.username ? " · @" + escapeHtml(p.username) : ""}</strong><small>${money(p.totalEarned)} монет заработано</small></div>
            <div class="friend-actions"><button type="button" data-friend-city="${escapeHtml(p.username || p.id)}">Город</button><button type="button" class="secondary" data-friend-remove="${escapeHtml(p.id)}">Убрать</button></div>
          </div>`).join("")
      : '<div class="inline-result">Пока нет друзей. Найди игрока выше и отправь ему заявку.</div>';

    requestsBox.querySelectorAll("[data-friend-accept]").forEach(button => button.addEventListener("click", () => respondFriend(button.dataset.friendAccept, "accept")));
    requestsBox.querySelectorAll("[data-friend-reject]").forEach(button => button.addEventListener("click", () => respondFriend(button.dataset.friendReject, "reject")));
    friendsBox.querySelectorAll("[data-friend-city]").forEach(button => button.addEventListener("click", () => openPlayerCity(button.dataset.friendCity)));
    friendsBox.querySelectorAll("[data-friend-remove]").forEach(button => button.addEventListener("click", () => removeFriend(button.dataset.friendRemove)));
  } catch (error) {
    requestsBox.innerHTML = '<div class="inline-result">' + escapeHtml(error.message) + '</div>';
    friendsBox.innerHTML = '<div class="inline-result">Не удалось загрузить друзей.</div>';
  }
}

async function sendFriendRequest(playerId) {
  try {
    const result = await api("/api/friends/request", "POST", { playerId: String(playerId) });
    toast(result.message || "Заявка отправлена!");
    await loadFriends();
  } catch (error) {
    toast(error.message);
  }
}

async function respondFriend(requestId, action) {
  try {
    const result = await api("/api/friends/" + encodeURIComponent(requestId) + "/respond", "POST", { action });
    toast(result.message || "Готово!");
    await loadFriends();
  } catch (error) {
    toast(error.message);
  }
}

async function removeFriend(friendId) {
  if (!window.confirm("Убрать этого игрока из друзей?")) return;
  try {
    const result = await api("/api/friends/" + encodeURIComponent(friendId), "DELETE");
    toast(result.message || "Игрок удалён из друзей.");
    await loadFriends();
  } catch (error) {
    toast(error.message);
  }
}

function updateProfile() {
  if (!state) return;
  const player = state.player || {};
  const totalBuildings = (state.buildings || []).reduce((sum, b) => sum + Number(b.level || 0), 0);
  const totalEarned = Number(state.totalEarned || 0);
  const level = Math.max(1, Math.floor(Math.sqrt(totalEarned / 1000)) + 1);
  $("profile-name").textContent = player.name || "Игрок";
  $("profile-username").textContent = (player.username ? "@" + player.username : "Telegram ID: " + (player.id || "—")) + (profileRank ? " · место в рейтинге: #" + profileRank : "");
  $("profile-avatar").textContent = (player.name || "И").trim().charAt(0).toUpperCase() || "👤";
  $("profile-balance").textContent = money(state.balance);
  $("profile-income").textContent = money(state.incomePerSecond);
  $("profile-earned").textContent = money(totalEarned);
  $("profile-buildings").textContent = totalBuildings;
  const levelBadge = document.querySelector(".level b");
  if (levelBadge) levelBadge.textContent = level;
  const achievements = [
    { icon:"🌱", name:"Первые шаги", desc:"Заработай 1 000 монет", done:totalEarned >= 1000 },
    { icon:"💰", name:"Капиталист", desc:"Заработай 10 000 монет", done:totalEarned >= 10000 },
    { icon:"🏭", name:"Промышленник", desc:"Построй 5 предприятий", done:totalBuildings >= 5 },
    { icon:"🏙️", name:"Магнат", desc:"Построй 15 предприятий", done:totalBuildings >= 15 },
    { icon:"⚡", name:"Энергия империи", desc:"Доход 100 монет/сек", done:Number(state.incomePerSecond) >= 100 },
    { icon:"👑", name:"Миллионер", desc:"Заработай 1 000 000 монет", done:totalEarned >= 1000000 }
  ];
  const list = $("achievements");
  if (list) list.innerHTML = achievements.map(a => `
    <div class="achievement ${a.done ? "" : "locked"}">
      <span class="medal">${a.icon}</span><b>${a.name}</b><small>${a.desc}</small>
    </div>`).join("");
}

function switchTab(tab) {
  const allowed = ["city", "business", "social", "profile"];
  if (!allowed.includes(tab)) return;
  activeTab = tab;
  document.querySelectorAll(".app-view").forEach(view => {
    const selected = view.id === "view-" + tab;
    view.hidden = !selected;
    view.classList.toggle("active", selected);
  });
  document.querySelectorAll(".bottom-nav button").forEach(button => {
    button.classList.toggle("active", button.dataset.tab === tab);
  });
  if (tab === "profile") { updateProfile(); loadProfileDetails(); }
  if (tab === "social") { loadLeaderboard(); loadFriends(); }
  const main = $("main-content");
  if (main) main.scrollTop = 0;
}

document.querySelectorAll(".bottom-nav button[data-tab]").forEach(button => {
  button.addEventListener("click", () => switchTab(button.dataset.tab));
});
document.querySelectorAll("[data-open-tab]").forEach(button => {
  button.addEventListener("click", () => switchTab(button.dataset.openTab));
});

async function openPlayerCity(search) {
  const result = $("social-result");
  try {
    const data = await api("/api/city/" + encodeURIComponent(String(search).replace(/^@/, "")));
    const player = data.player || {};
    const stats = data.stats || {};
    const buildings = data.buildings || [];
    result.innerHTML = `
      <div class="city-visit-card">
        <h3>🏙️ ${escapeHtml(player.name || "Игрок")}${player.username ? " · @" + escapeHtml(player.username) : ""}</h3>
        <p>Уровень ${Number(stats.level || 1)} · предприятий: ${Number(stats.totalBuildings || 0)}</p>
        <p>Доход: ${money(stats.incomePerSecond)} монет/сек · всего заработано: ${money(stats.totalEarned)}</p>
        <p>${buildings.map(b => escapeHtml(b.name) + ": " + Number(b.level || 0)).join(" · ")}</p>
        <div class="city-card-actions">
          <button id="open-found-city" type="button">Открыть город</button>
          ${String(player.id) !== String(state?.player?.id) ? '<button id="send-friend-request" class="friend-add" type="button">＋ В друзья</button>' : ""}
        </div>
      </div>`;
    $("open-found-city").addEventListener("click", () => visitCity(data));
    const addButton = $("send-friend-request");
    if (addButton) addButton.addEventListener("click", () => sendFriendRequest(player.id));
  } catch (e) {
    result.textContent = e.message;
  }
}

async function findPlayerCity() {
  const input = $("player-id");
  const result = $("social-result");
  const id = input.value.trim();
  if (!id) {
    result.textContent = "Введи @username или Telegram ID.";
    return;
  }
  const search = id.replace(/^@/, "");
  if (!/^[a-zA-Z0-9_]{3,32}$/.test(search) && !/^[0-9]{5,20}$/.test(search)) {
    result.textContent = "Введи корректный @username или Telegram ID.";
    return;
  }
  result.textContent = "Ищем игрока…";
  $("find-player").disabled = true;
  try {
    await openPlayerCity(search);
  } finally {
    $("find-player").disabled = false;
  }
}

function visitCity(data) {
  viewedCity = data;
  $("city-name").textContent = "ГОРОД: " + (data.player?.username ? "@" + data.player.username : data.player?.name || "ИГРОК");
  $("return-own-city").hidden = false;
  $("tap").hidden = true;
  switchTab("city");
  rebuildCity();
}

function returnToOwnCity() {
  viewedCity = null;
  $("city-name").textContent = "ТВОЙ ГОРОД";
  $("return-own-city").hidden = true;
  $("tap").hidden = false;
  rebuildCity();
}

$("find-player").addEventListener("click", findPlayerCity);
$("player-id").addEventListener("keydown", event => {
  if (event.key === "Enter") findPlayerCity();
});
$("return-own-city").addEventListener("click", returnToOwnCity);

let scene;
let camera;
let renderer;
let cityGroup;
let animationId;

function disposeObject(obj) {
  obj.geometry?.dispose();

  if (Array.isArray(obj.material)) {
    obj.material.forEach(m => m.dispose());
  } else {
    obj.material?.dispose();
  }
}

function makeBuilding(x, z, width, height, depth, color) {
  const geometry = new THREE.BoxGeometry(width, height, depth);

  const material = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.78,
    metalness: 0.12
  });

  const mesh = new THREE.Mesh(geometry, material);

  mesh.position.set(x, height / 2, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;

  cityGroup.add(mesh);

  const roof = new THREE.Mesh(
    new THREE.BoxGeometry(width * 0.86, 0.12, depth * 0.86),
    new THREE.MeshStandardMaterial({
      color: 0x7bd9e8,
      metalness: 0.45,
      roughness: 0.35
    })
  );

  roof.position.set(x, height + 0.07, z);
  cityGroup.add(roof);
}

function rebuildCity() {
  if (!cityGroup || !state) return;

  while (cityGroup.children.length) {
    const obj = cityGroup.children[0];

    cityGroup.remove(obj);
    disposeObject(obj);
  }

  const ground = new THREE.Mesh(
    new THREE.BoxGeometry(15, 0.25, 12),
    new THREE.MeshStandardMaterial({
      color: 0x263e43,
      roughness: 1
    })
  );

  ground.position.y = -0.16;
  ground.receiveShadow = true;

  cityGroup.add(ground);

  const road = new THREE.Mesh(
    new THREE.BoxGeometry(15, 0.04, 1.1),
    new THREE.MeshStandardMaterial({
      color: 0x293746,
      roughness: 1
    })
  );

  road.position.set(0, 0, -1.7);
  cityGroup.add(road);

  const cityState = viewedCity ? { buildings: viewedCity.buildings || [] } : state;
  const levels = (cityState.buildings || []).reduce(
    (n, b) => n + Number(b.level || 0),
    0
  );

  makeBuilding(
    -3.7,
    1.2,
    1.7,
    1.4 + (state.buildings[0]?.level || 0) * 0.18,
    1.5,
    0x397d91
  );

  for (let i = 0; i < Math.min(levels, 8); i++) {
    const x = -1.2 + (i % 4) * 2.1;
    const z = i < 4 ? 1.1 : -3.4;

    makeBuilding(
      x,
      z,
      1.35,
      1.1 + (i % 3) * 0.65,
      1.35,
      [0x477f91, 0x6a8292, 0x4d8c77, 0x8c7953][i % 4]
    );
  }
}

function init3D() {
  const wrap = $("scene-wrap");

  try {
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x10263b);

    camera = new THREE.PerspectiveCamera(
      42,
      wrap.clientWidth / wrap.clientHeight,
      0.1,
      100
    );

    const target = new THREE.Vector3(0, 0, 0);
    const spherical = new THREE.Spherical();

    spherical.setFromVector3(
      new THREE.Vector3(12, 11, 14)
    );

    const minRadius = 7;
    const maxRadius = 30;

    function applyCamera() {
      const offset = new THREE.Vector3().setFromSpherical(spherical);

      camera.position.copy(target).add(offset);
      camera.lookAt(target);
    }

    applyCamera();

    renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false
    });

    renderer.setPixelRatio(
      Math.min(window.devicePixelRatio || 1, 1.7)
    );

    renderer.setSize(
      wrap.clientWidth,
      wrap.clientHeight
    );

    renderer.shadowMap.enabled = true;

    const canvas = renderer.domElement;

    canvas.style.touchAction = "none";
    canvas.style.userSelect = "none";
    canvas.style.webkitUserSelect = "none";
    canvas.style.webkitTouchCallout = "none";
    canvas.style.display = "block";

    wrap.prepend(canvas);

    scene.add(
      new THREE.HemisphereLight(
        0xb9e8ff,
        0x243342,
        2
      )
    );

    const sun = new THREE.DirectionalLight(
      0xffffff,
      2.4
    );

    sun.position.set(7, 12, 8);
    sun.castShadow = true;
    scene.add(sun);

    cityGroup = new THREE.Group();
    scene.add(cityGroup);

    const grid = new THREE.GridHelper(
      18,
      18,
      0x31536a,
      0x1d394d
    );

    grid.position.y = -0.02;
    scene.add(grid);

    rebuildCity();

    const pointers = new Map();

    let lastX = 0;
    let lastY = 0;
    let lastPinchDistance = 0;

    function getPinchDistance() {
      const points = [...pointers.values()];

      if (points.length < 2) return 0;

      return Math.hypot(
        points[0].x - points[1].x,
        points[0].y - points[1].y
      );
    }

    canvas.addEventListener("contextmenu", e => {
      e.preventDefault();
    });

    canvas.addEventListener("pointerdown", e => {
      e.preventDefault();

      pointers.set(e.pointerId, {
        x: e.clientX,
        y: e.clientY
      });

      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (_) {}

      if (pointers.size === 1) {
        lastX = e.clientX;
        lastY = e.clientY;
      }

      if (pointers.size === 2) {
        lastPinchDistance = getPinchDistance();
      }
    });

    canvas.addEventListener("pointermove", e => {
      if (!pointers.has(e.pointerId)) return;

      e.preventDefault();

      pointers.set(e.pointerId, {
        x: e.clientX,
        y: e.clientY
      });

      if (pointers.size === 1) {
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;

        spherical.theta -= dx * 0.006;
        spherical.phi -= dy * 0.006;

        spherical.phi = THREE.MathUtils.clamp(
          spherical.phi,
          0.28,
          1.38
        );

        applyCamera();

        lastX = e.clientX;
        lastY = e.clientY;
      }

      if (pointers.size === 2) {
        const distance = getPinchDistance();

        if (lastPinchDistance > 0 && distance > 0) {
          const difference = lastPinchDistance - distance;

          spherical.radius += difference * 0.035;

          spherical.radius = THREE.MathUtils.clamp(
            spherical.radius,
            minRadius,
            maxRadius
          );

          applyCamera();
        }

        lastPinchDistance = distance;
      }
    });

    function releasePointer(e) {
      pointers.delete(e.pointerId);

      if (pointers.size < 2) {
        lastPinchDistance = 0;
      }

      if (pointers.size === 1) {
        const remaining = [...pointers.values()][0];

        lastX = remaining.x;
        lastY = remaining.y;
      }
    }

    canvas.addEventListener("pointerup", releasePointer);
    canvas.addEventListener("pointercancel", releasePointer);
    canvas.addEventListener("lostpointercapture", releasePointer);

    canvas.addEventListener("wheel", e => {
      e.preventDefault();

      spherical.radius += e.deltaY * 0.012;

      spherical.radius = THREE.MathUtils.clamp(
        spherical.radius,
        minRadius,
        maxRadius
      );

      applyCamera();
    }, { passive: false });

    function animate() {
      animationId = requestAnimationFrame(animate);
      renderer.render(scene, camera);
    }

    animate();

    $("scene-loading").style.display = "none";

    window.addEventListener("resize", () => {
      if (!renderer || !camera) return;

      const w = wrap.clientWidth;
      const h = wrap.clientHeight;

      if (!w || !h) return;

      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });

  } catch (e) {
    $("scene-loading").textContent =
      "3D-графика недоступна в этом браузере";

    console.error(e);
  }
}

// Обновляем баланс с сервера каждую секунду: доход начисляется и во время игры.
setInterval(async () => {
  if (!state) return;
  try {
    state = await api("/api/state");
    renderStats();
  } catch (error) {
    console.warn("Не удалось обновить доход:", error);
  }
}, 1000);

(async function start() {
  if (demoMode) {
    toast("Демо-режим: подключи бота для настоящих аккаунтов");
  }

  try {
    await refresh();
    init3D();
  } catch (e) {
    $("scene-loading").textContent = e.message;
    toast(e.message);
  }
})();