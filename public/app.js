import * as THREE from "three";

const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

const demoMode = !tg?.initData;
const headers = demoMode ? { "x-demo-user": "demo-player" } : { "x-telegram-init-data": tg.initData };
let state = null;
let toastTimer;

const $ = id => document.getElementById(id);
function money(n) { return Math.floor(Number(n) || 0).toLocaleString("ru-RU"); }
function toast(message) {
  const el = $("toast"); el.textContent = message; el.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove("show"), 1800);
}
async function api(url, method = "GET", body) {
  const res = await fetch(url, { method, headers: { ...headers, ...(body ? {"Content-Type":"application/json"} : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Ошибка сервера");
  return data;
}
function render() {
  if (!state) return;
  $("balance").textContent = money(state.balance);
  $("income").textContent = money(state.incomePerSecond);
  $("tap-power").textContent = `+${money(state.clickPower)}`;
  const icons = { workshop:"🏭", factory:"🏗️", refinery:"🛢️" };
  $("buildings").innerHTML = state.buildings.map(b => `
    <div class="building">
      <div class="emoji">${icons[b.key]}</div>
      <div class="info"><strong>${b.name} · ур. ${b.level}</strong><small>+${money(b.income)} монет/сек · ${b.description}</small></div>
      <button data-buy="${b.key}" ${state.balance < b.cost ? "disabled" : ""}>Купить<br>${money(b.cost)}</button>
    </div>`).join("");
  $("buildings").querySelectorAll("[data-buy]").forEach(btn => btn.addEventListener("click", () => buy(btn.dataset.buy)));
}
async function refresh() { state = await api("/api/state"); render(); }
async function tap() {
  try { state = await api("/api/tap", "POST", {}); render(); }
  catch(e) { toast(e.message); }
}
async function buy(key) {
  try { state = await api("/api/build", "POST", { key }); render(); toast("Предприятие улучшено!"); rebuildCity(); }
  catch(e) { toast(e.message); }
}
$("tap").addEventListener("click", tap);

$("nav-business").addEventListener("click", () => document.querySelector(".business").scrollIntoView({behavior:"smooth"}));
$("nav-social").addEventListener("click", () => toast("Социальный город появится в следующем обновлении"));
$("nav-profile").addEventListener("click", () => toast("Профиль игрока появится в следующем обновлении"));

let scene, camera, renderer, cityGroup, animationId;
function makeBuilding(x, z, width, height, depth, color) {
  const geometry = new THREE.BoxGeometry(width, height, depth);
  const material = new THREE.MeshStandardMaterial({ color, roughness: .78, metalness: .12 });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(x, height / 2, z);
  mesh.castShadow = true; mesh.receiveShadow = true;
  cityGroup.add(mesh);
  const roof = new THREE.Mesh(new THREE.BoxGeometry(width * .86, .12, depth * .86),
    new THREE.MeshStandardMaterial({ color: 0x7bd9e8, metalness: .45, roughness: .35 }));
  roof.position.set(x, height + .07, z); cityGroup.add(roof);
}
function rebuildCity() {
  if (!cityGroup || !state) return;
  while (cityGroup.children.length) {
    const obj = cityGroup.children.pop();
    obj.geometry?.dispose();
    if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose()); else obj.material?.dispose();
  }
  const ground = new THREE.Mesh(new THREE.BoxGeometry(15, .25, 12), new THREE.MeshStandardMaterial({color:0x263e43, roughness:1}));
  ground.position.y = -.16; ground.receiveShadow = true; cityGroup.add(ground);
  const roadMat = new THREE.MeshStandardMaterial({color:0x293746, roughness:1});
  const road = new THREE.Mesh(new THREE.BoxGeometry(15,.04,1.1),roadMat); road.position.set(0,0,-1.7); cityGroup.add(road);
  const levels = state.buildings.reduce((n,b)=>n+b.level,0);
  makeBuilding(-3.7, 1.2, 1.7, 1.4 + (state.buildings[0]?.level||0)*.18, 1.5, 0x397d91);
  for(let i=0;i<Math.min(levels,8);i++){
    const x =  -1.2 + (i%4)*2.1, z = i<4 ? 1.1 : -3.4;
    makeBuilding(x,z,1.35,1.1 + (i%3)*.65,1.35,[0x477f91,0x6a8292,0x4d8c77,0x8c7953][i%4]);
  }
}
function init3D() {
  const wrap = $("scene-wrap");
  try {
    scene = new THREE.Scene(); scene.background = new THREE.Color(0x10263b);
    camera = new THREE.PerspectiveCamera(42, wrap.clientWidth / wrap.clientHeight, .1, 100);
    camera.position.set(12, 11, 14); camera.lookAt(0,0,0);
    renderer = new THREE.WebGLRenderer({antialias:true, alpha:false});
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.7));
    renderer.setSize(wrap.clientWidth, wrap.clientHeight);
    renderer.shadowMap.enabled = true;
    wrap.prepend(renderer.domElement);
    scene.add(new THREE.HemisphereLight(0xb9e8ff,0x243342,2));
    const sun = new THREE.DirectionalLight(0xffffff,2.4); sun.position.set(7,12,8); sun.castShadow=true; scene.add(sun);
    cityGroup = new THREE.Group(); scene.add(cityGroup);
    const grid = new THREE.GridHelper(18,18,0x31536a,0x1d394d); grid.position.y=-.02; scene.add(grid);
    rebuildCity();
    let dragging=false, lastX=0;
    renderer.domElement.addEventListener("pointerdown",e=>{dragging=true;lastX=e.clientX;});
    window.addEventListener("pointerup",()=>dragging=false);
    renderer.domElement.addEventListener("pointermove",e=>{if(dragging){cityGroup.rotation.y+=(e.clientX-lastX)*.009;lastX=e.clientX;}});
    function animate(){animationId=requestAnimationFrame(animate);renderer.render(scene,camera);}
    animate();
    $("scene-loading").style.display="none";
    window.addEventListener("resize",()=>{
      const w=wrap.clientWidth,h=wrap.clientHeight;camera.aspect=w/h;camera.updateProjectionMatrix();renderer.setSize(w,h);
    });
  } catch(e) { $("scene-loading").textContent="3D-графика недоступна в этом браузере"; console.error(e); }
}

(async function start(){
  if (demoMode) toast("Демо-режим: подключи бота для настоящих аккаунтов");
  try { await refresh(); init3D(); }
  catch(e) { $("scene-loading").textContent=e.message; toast(e.message); }
})();
