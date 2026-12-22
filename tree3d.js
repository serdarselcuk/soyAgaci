// 3D "space" family tree.
//
// Pure layout/visibility logic (buildGraph, computeLayout, ancestorsOf)
// has no DOM/Three.js dependency and is unit-tested in Node. The renderer
// (createTree3D) lazy-loads Three.js from a pinned CDN only when the
// Tree tab is shown, so the rest of the app never pays for it and a CDN /
// WebGL failure can fall back to the 2D list.

export const THREE_VERSION = "0.160.0";

// ---------------------------------------------------------------------------
// Pure graph + layout logic
// ---------------------------------------------------------------------------

const byBirthThenName = (a, b) =>
  String(a.birth_date || "9999").localeCompare(String(b.birth_date || "9999")) ||
  `${a.first_name} ${a.last_name}`.localeCompare(`${b.first_name} ${b.last_name}`);

export function buildGraph(persons, parentChild, partnerships) {
  const byId = new Map(persons.map((p) => [p.id, p]));
  const childrenOf = new Map(persons.map((p) => [p.id, []]));
  const parentsOf = new Map(persons.map((p) => [p.id, []]));
  const spousesOf = new Map(persons.map((p) => [p.id, []]));
  for (const link of parentChild || []) {
    if (!byId.has(link.parent_id) || !byId.has(link.child_id)) continue;
    if (link.parent_id === link.child_id) continue;
    if (!childrenOf.get(link.parent_id).includes(link.child_id)) {
      childrenOf.get(link.parent_id).push(link.child_id);
    }
    if (!parentsOf.get(link.child_id).includes(link.parent_id)) {
      parentsOf.get(link.child_id).push(link.parent_id);
    }
  }
  for (const rel of partnerships || []) {
    if (!byId.has(rel.person_a_id) || !byId.has(rel.person_b_id)) continue;
    if (rel.person_a_id === rel.person_b_id) continue;
    if (!spousesOf.get(rel.person_a_id).includes(rel.person_b_id)) {
      spousesOf.get(rel.person_a_id).push(rel.person_b_id);
    }
    if (!spousesOf.get(rel.person_b_id).includes(rel.person_a_id)) {
      spousesOf.get(rel.person_b_id).push(rel.person_a_id);
    }
  }
  for (const ids of childrenOf.values()) {
    ids.sort((a, b) => byBirthThenName(byId.get(a), byId.get(b)));
  }
  return { byId, childrenOf, parentsOf, spousesOf };
}

function descendantCount(id, graph, cap = 10000) {
  const seen = new Set();
  const stack = [id];
  while (stack.length && seen.size < cap) {
    const cur = stack.pop();
    for (const child of graph.childrenOf.get(cur) || []) {
      if (!seen.has(child)) { seen.add(child); stack.push(child); }
    }
  }
  return seen.size;
}

// Root: the tree's stored root if valid, else the parentless person with
// the most descendants (the top of the biggest branch).
export function pickRoot(persons, graph, rootId) {
  if (rootId && graph.byId.has(rootId)) return rootId;
  if (!persons.length) return null;
  const parentless = persons.filter((p) => !(graph.parentsOf.get(p.id) || []).length);
  const pool = parentless.length ? parentless : persons;
  return pool
    .map((p) => ({ id: p.id, n: descendantCount(p.id, graph) }))
    .sort((a, b) => b.n - a.n)[0].id;
}

// Ancestor chain from a root down to `id` (for search: expand the path).
export function ancestorsOf(id, graph) {
  const chain = [];
  const seen = new Set([id]);
  let cur = id;
  while (true) {
    const parent = (graph.parentsOf.get(cur) || []).find((p) => !seen.has(p));
    if (!parent) break;
    chain.unshift(parent);
    seen.add(parent);
    cur = parent;
  }
  return chain;
}

const UNIT = 2.3;        // horizontal space per person
const SPOUSE_DX = 1.55;  // spouse offset from the main person
const LEVEL_DY = 3.4;    // vertical drop per generation

// Visible set: roots + their spouses; children appear when a parent is in
// `expanded`; spouses of visible people are always visible. Disconnected
// branches (orphans not under the root) become extra roots so nobody is
// unreachable. Layout: tidy subtree widths, generation = Y, siblings
// spread on X, branches drift on Z for depth. Deterministic.
export function computeLayout({ persons, parentChild, partnerships,
                                rootId = null, expanded = new Set() }) {
  const graph = buildGraph(persons, parentChild, partnerships);
  const expandedSet = expanded instanceof Set ? expanded : new Set(expanded);
  const root = pickRoot(persons, graph, rootId);
  const positions = new Map();
  const visible = new Set();
  const depthOf = new Map();
  if (!root) return { graph, root, positions, visible, depthOf,
                       hiddenChildCounts: new Map(), roots: [] };

  // --- visibility ---------------------------------------------------------
  const queue = [];
  const show = (id, depth) => {
    if (visible.has(id)) {
      if (depth < depthOf.get(id)) depthOf.set(id, depth);
      return;
    }
    visible.add(id);
    depthOf.set(id, depth);
    queue.push(id);
  };
  show(root, 0);
  while (queue.length) {
    const id = queue.shift();
    const depth = depthOf.get(id);
    for (const spouse of graph.spousesOf.get(id) || []) show(spouse, depth);
    if (expandedSet.has(id)) {
      for (const child of graph.childrenOf.get(id) || []) show(child, depth + 1);
    }
  }
  // Extra roots for branches disconnected from the main root (only their
  // top person + spouse until expanded, same rule as the main root).
  const roots = [root];
  const orphanTops = persons
    .filter((p) => !visible.has(p.id) &&
      !(graph.parentsOf.get(p.id) || []).length &&
      // A parentless spouse of someone in the main tree (e.g. Mum) is not
      // a separate root — she appears when her partner does.
      !(graph.spousesOf.get(p.id) || []).some((s) =>
        visible.has(s) || (graph.parentsOf.get(s) || []).length))
    .sort(byBirthThenName);
  for (const top of orphanTops) {
    if (visible.has(top.id)) continue;
    roots.push(top.id);
    show(top.id, 0);
    while (queue.length) {
      const id = queue.shift();
      const depth = depthOf.get(id);
      for (const spouse of graph.spousesOf.get(id) || []) show(spouse, depth);
      if (expandedSet.has(id)) {
        for (const child of graph.childrenOf.get(id) || []) show(child, depth + 1);
      }
    }
  }
  // Anyone still hidden only because every ancestor is collapsed is fine;
  // anyone hidden with no visible ancestor chain at all (cycle-only data)
  // gets shown as its own root rather than vanishing.
  for (const p of persons) {
    if (visible.has(p.id)) continue;
    const chain = ancestorsOf(p.id, graph);
    const spouseChain = (graph.spousesOf.get(p.id) || [])
      .flatMap((s) => [s, ...ancestorsOf(s, graph)]);
    if (!chain.some((a) => visible.has(a)) &&
        !spouseChain.some((a) => visible.has(a))) {
      roots.push(p.id);
      show(p.id, 0);
      while (queue.length) {
        const id = queue.shift();
        const depth = depthOf.get(id);
        for (const spouse of graph.spousesOf.get(id) || []) show(spouse, depth);
        if (expandedSet.has(id)) {
          for (const child of graph.childrenOf.get(id) || []) show(child, depth + 1);
        }
      }
    }
  }

  const hiddenChildCounts = new Map();
  for (const id of visible) {
    const hidden = (graph.childrenOf.get(id) || [])
      .filter((c) => !visible.has(c)).length;
    if (hidden) hiddenChildCounts.set(id, hidden);
  }

  // --- tidy layout ---------------------------------------------------------
  // Each visible child hangs under ONE primary parent (the visible parent
  // closest to a root) so subtrees don't double-draw. Spouses ride along
  // in the main person's unit, side by side.
  const primaryParent = new Map();
  for (const id of visible) {
    const parents = (graph.parentsOf.get(id) || []).filter((p) => visible.has(p));
    if (parents.length) {
      parents.sort((a, b) => (depthOf.get(a) - depthOf.get(b)) ||
        String(a).localeCompare(String(b)));
      primaryParent.set(id, parents[0]);
    }
  }
  const treeChildren = new Map([...visible].map((id) => [id, []]));
  for (const [child, parent] of primaryParent) {
    if (child !== parent) treeChildren.get(parent).push(child);
  }
  for (const ids of treeChildren.values()) {
    ids.sort((a, b) => byBirthThenName(graph.byId.get(a), graph.byId.get(b)));
  }
  // A spouse who is also a primary-tree node elsewhere (married into the
  // family but with own parents shown) keeps their own slot; only spouses
  // without a primary parent ride in the unit.
  const ridingSpouses = new Map();
  const isRider = new Set();
  for (const id of visible) {
    if (primaryParent.has(id) && !roots.includes(id)) continue;
    const riders = (graph.spousesOf.get(id) || [])
      .filter((s) => visible.has(s) && !primaryParent.has(s) && s !== id);
    if (riders.length) {
      ridingSpouses.set(id, riders);
      riders.forEach((r) => isRider.add(r));
    }
  }

  const widthMemo = new Map();
  const subtreeWidth = (id, seen) => {
    if (widthMemo.has(id)) return widthMemo.get(id);
    if (seen.has(id)) return UNIT; // cycle guard
    seen.add(id);
    const unitWidth = UNIT + (ridingSpouses.get(id)?.length || 0) * SPOUSE_DX;
    const kids = (treeChildren.get(id) || []).filter((c) => !isRider.has(c));
    const kidsWidth = kids.reduce((sum, c) => sum + subtreeWidth(c, seen), 0);
    const width = Math.max(unitWidth, kidsWidth);
    widthMemo.set(id, width);
    return width;
  };

  const place = (id, centerX, z, seen) => {
    if (positions.has(id) || seen.has(id)) return;
    seen.add(id);
    const depth = depthOf.get(id) || 0;
    const riders = ridingSpouses.get(id) || [];
    const mainX = centerX - (riders.length * SPOUSE_DX) / 2;
    positions.set(id, { x: mainX, y: -depth * LEVEL_DY, z, depth });
    riders.forEach((spouse, i) => {
      positions.set(spouse, {
        x: mainX + SPOUSE_DX * (i + 1), y: -depth * LEVEL_DY, z, depth,
      });
    });
    const kids = (treeChildren.get(id) || []).filter((c) => !isRider.has(c));
    if (!kids.length) return;
    const total = kids.reduce((sum, c) => sum + subtreeWidth(c, new Set()), 0);
    let cursor = centerX - total / 2;
    kids.forEach((child, i) => {
      const w = subtreeWidth(child, new Set());
      const branchZ = z + (i - (kids.length - 1) / 2) * 0.85;
      place(child, cursor + w / 2, Math.max(-14, Math.min(14, branchZ)), seen);
      cursor += w;
    });
  };

  let clusterX = 0;
  for (const r of roots) {
    if (positions.has(r)) continue;
    const w = subtreeWidth(r, new Set());
    place(r, clusterX + w / 2, 0, new Set());
    clusterX += w + UNIT * 2;
  }
  // Safety net: any visible person the tidy pass missed (odd cycles /
  // spouse-only links) gets a slot on their generation row.
  let stray = 0;
  for (const id of visible) {
    if (!positions.has(id)) {
      const depth = depthOf.get(id) || 0;
      positions.set(id, { x: clusterX + stray * UNIT, y: -depth * LEVEL_DY,
                          z: -6, depth });
      stray++;
    }
  }

  return { graph, root, roots, positions, visible, depthOf, hiddenChildCounts };
}

// ---------------------------------------------------------------------------
// Three.js renderer (browser only; lazy CDN load)
// ---------------------------------------------------------------------------

function initialsOf(person) {
  const a = (person.first_name || "?").trim()[0] || "?";
  const b = (person.last_name || "").trim()[0] || "";
  return (a + b).toUpperCase();
}

const AVATAR_COLORS = ["#2f5d3a", "#7a4a21", "#33526e", "#6e3350",
                       "#4a5d23", "#5d3a6e", "#215e5a", "#8a5a1d"];
function colorFor(person) {
  const s = `${person.first_name} ${person.last_name}`;
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

export async function createTree3D(container, { onPersonClick } = {}) {
  const THREE = await import("three");
  const { OrbitControls } = await import(
    "three/addons/controls/OrbitControls.js");

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  container.appendChild(renderer.domElement);
  renderer.domElement.style.display = "block";
  renderer.domElement.style.touchAction = "none";

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x070b16);
  scene.fog = new THREE.FogExp2(0x070b16, 0.0035);

  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 600);
  camera.position.set(0, 2, 30);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 4;
  controls.maxDistance = 220;

  // Stars
  {
    const count = 1600;
    const pos = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const r = 140 + Math.random() * 160;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      pos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      pos[i * 3 + 1] = r * Math.cos(phi) * 0.6;
      pos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const stars = new THREE.Points(geo, new THREE.PointsMaterial({
      color: 0xcfe0ff, size: 0.55, sizeAttenuation: true,
      transparent: true, opacity: 0.85, depthWrite: false,
    }));
    scene.add(stars);
  }
  scene.add(new THREE.AmbientLight(0xffffff, 1));

  let group = null;          // current tree objects
  let pickables = [];        // sprites with userData.personId
  let layout = null;
  let destroyed = false;
  let camAnim = null;        // {fromPos,toPos,fromTarget,toTarget,t}
  const textureCache = new Map(); // personId+url -> Promise<THREE.Texture>

  function discTexture(person, photoUrl) {
    const key = `${person.id}|${photoUrl || ""}`;
    if (textureCache.has(key)) return textureCache.get(key);
    const promise = new Promise((resolve) => {
      const size = 256;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext("2d");
      const finish = () => {
        // Gold-green ring + soft glow edge
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2 - 7, 0, Math.PI * 2);
        ctx.lineWidth = 10;
        ctx.strokeStyle = "#d9a441";
        ctx.stroke();
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 4;
        resolve(tex);
      };
      const drawInitials = () => {
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2 - 4, 0, Math.PI * 2);
        ctx.fillStyle = colorFor(person);
        ctx.fill();
        ctx.fillStyle = "#fff8ea";
        ctx.font = `700 ${size * 0.36}px Georgia, serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(initialsOf(person), size / 2, size / 2 + 4);
        finish();
      };
      if (!photoUrl) { drawInitials(); return; }
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        ctx.save();
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2 - 4, 0, Math.PI * 2);
        ctx.clip();
        const scale = Math.max(size / img.width, size / img.height);
        const w = img.width * scale, h = img.height * scale;
        ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
        ctx.restore();
        finish();
      };
      img.onerror = drawInitials;
      img.src = photoUrl;
    });
    textureCache.set(key, promise);
    return promise;
  }

  function labelTexture(text, sub) {
    const w = 512, h = sub ? 150 : 104;
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.textAlign = "center";
    ctx.shadowColor = "rgba(0,0,0,.9)";
    ctx.shadowBlur = 10;
    ctx.fillStyle = "#f4ecd9";
    let fontSize = 52;
    ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
    while (ctx.measureText(text).width > w - 24 && fontSize > 26) {
      fontSize -= 4;
      ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
    }
    ctx.fillText(text, w / 2, 62);
    if (sub) {
      ctx.font = "400 38px system-ui, sans-serif";
      ctx.fillStyle = "#b9c4a8";
      ctx.fillText(sub, w / 2, 118);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  function badgeTexture(n) {
    const size = 128;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2 - 6, 0, Math.PI * 2);
    ctx.fillStyle = "#d9a441";
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = "#070b16";
    ctx.stroke();
    ctx.fillStyle = "#1c1503";
    ctx.font = "700 52px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`+${n}`, size / 2, size / 2 + 2);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  const lineMatChild = new THREE.LineBasicMaterial({
    color: 0x8fbf7f, transparent: true, opacity: 0.55,
  });
  const lineMatSpouse = new THREE.LineDashedMaterial({
    color: 0xe0a458, transparent: true, opacity: 0.9,
    dashSize: 0.28, gapSize: 0.18,
  });

  function curveLine(a, b, material) {
    const mid = new THREE.Vector3(
      (a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2 - 0.6);
    const curve = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(a.x, a.y, a.z), mid,
      new THREE.Vector3(b.x, b.y, b.z));
    const geo = new THREE.BufferGeometry()
      .setFromPoints(curve.getPoints(20));
    const line = new THREE.Line(geo, material);
    if (material.isLineDashedMaterial) line.computeLineDistances();
    return line;
  }

  function disposeGroup() {
    if (!group) return;
    group.traverse((obj) => {
      obj.geometry?.dispose?.();
      if (obj.material) {
        // Keep cached disc textures; dispose label/badge textures.
        if (obj.userData.ownTexture) obj.material.map?.dispose?.();
        if (obj.material !== lineMatChild && obj.material !== lineMatSpouse) {
          obj.material.dispose?.();
        }
      }
    });
    scene.remove(group);
    group = null;
    pickables = [];
  }

  async function setData({ persons, parentChild, partnerships, rootId,
                           expanded, photoUrlFor }) {
    layout = computeLayout({ persons, parentChild, partnerships,
                             rootId, expanded });
    disposeGroup();
    group = new THREE.Group();
    scene.add(group);
    const { positions, visible, hiddenChildCounts, graph } = layout;
    const years = (p) => {
      const b = p.birth_date?.slice(0, 4), d = p.death_date?.slice(0, 4);
      return b || d ? `${b || "?"} – ${d || ""}` : "";
    };

    // Links first (under nodes)
    for (const link of parentChild || []) {
      const a = positions.get(link.parent_id);
      const b = positions.get(link.child_id);
      if (a && b) group.add(curveLine(a, b, lineMatChild));
    }
    const seenPairs = new Set();
    for (const rel of partnerships || []) {
      const key = [rel.person_a_id, rel.person_b_id].sort().join("|");
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const a = positions.get(rel.person_a_id);
      const b = positions.get(rel.person_b_id);
      if (a && b) group.add(curveLine(a, b, lineMatSpouse));
    }

    // Nodes
    const jobs = [];
    for (const id of visible) {
      const person = graph.byId.get(id);
      const pos = positions.get(id);
      if (!person || !pos) continue;
      jobs.push((async () => {
        const tex = await discTexture(person, photoUrlFor?.(person) || null);
        if (destroyed || !group) return;
        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
          map: tex, transparent: true, depthWrite: false,
        }));
        const scale = pos.depth === 0 ? 2.5 : 2.05;
        sprite.scale.set(scale, scale, 1);
        sprite.position.set(pos.x, pos.y, pos.z);
        sprite.userData.personId = id;
        group.add(sprite);
        pickables.push(sprite);

        const label = new THREE.Sprite(new THREE.SpriteMaterial({
          map: labelTexture(
            `${person.first_name || ""} ${person.last_name || ""}`.trim(),
            years(person)),
          transparent: true, depthWrite: false,
        }));
        label.userData.ownTexture = true;
        label.scale.set(3.4, years(person) ? 1.0 : 0.7, 1);
        label.position.set(pos.x, pos.y - scale / 2 - 0.55, pos.z);
        group.add(label);

        const hidden = hiddenChildCounts.get(id);
        if (hidden) {
          const badge = new THREE.Sprite(new THREE.SpriteMaterial({
            map: badgeTexture(hidden), transparent: true, depthWrite: false,
          }));
          badge.userData.ownTexture = true;
          badge.scale.set(0.85, 0.85, 1);
          badge.position.set(pos.x + scale / 2 - 0.15,
                             pos.y - scale / 2 + 0.15, pos.z + 0.1);
          group.add(badge);
        }
      })());
    }
    await Promise.all(jobs);
    return layout;
  }

  function flyTo(target, distance = 16) {
    const dir = camera.position.clone().sub(controls.target).normalize();
    if (dir.lengthSq() < 0.01) dir.set(0, 0.25, 1).normalize();
    camAnim = {
      fromPos: camera.position.clone(),
      toPos: target.clone().add(dir.multiplyScalar(distance)),
      fromTarget: controls.target.clone(),
      toTarget: target.clone(),
      t: 0,
    };
  }

  function focusPerson(id, distance = 15) {
    const pos = layout?.positions.get(id);
    if (!pos) return false;
    flyTo(new THREE.Vector3(pos.x, pos.y, pos.z), distance);
    return true;
  }

  function resetView() {
    if (!layout?.positions.size) return;
    const pts = [...layout.positions.values()];
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const rootPos = layout.positions.get(layout.root);
    const target = rootPos
      ? new THREE.Vector3(rootPos.x, rootPos.y - 3, rootPos.z)
      : new THREE.Vector3(cx, cy, 0);
    const spread = Math.max(...pts.map((p) => Math.abs(p.x - cx)), 8);
    camAnim = {
      fromPos: camera.position.clone(),
      toPos: target.clone().add(new THREE.Vector3(
        0, 4, Math.min(90, Math.max(26, spread * 1.15)))),
      fromTarget: controls.target.clone(),
      toTarget: target,
      t: 0,
    };
  }

  // Click vs drag: only a short, near-stationary press counts as a click.
  const raycaster = new THREE.Raycaster();
  let downAt = null;
  renderer.domElement.addEventListener("pointerdown", (e) => {
    downAt = { x: e.clientX, y: e.clientY, t: performance.now() };
  });
  renderer.domElement.addEventListener("pointerup", (e) => {
    if (!downAt) return;
    const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
    const dt = performance.now() - downAt.t;
    downAt = null;
    if (moved > 6 || dt > 450) return;
    const rect = renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(pickables, false)[0];
    if (hit?.object.userData.personId) {
      onPersonClick?.(hit.object.userData.personId, e.clientX, e.clientY);
    }
  });

  function resize() {
    const w = container.clientWidth || 800;
    const h = container.clientHeight || 560;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();

  let raf = 0;
  const clock = new THREE.Clock();
  function tick() {
    if (destroyed) return;
    raf = requestAnimationFrame(tick);
    const dt = Math.min(clock.getDelta(), 0.05);
    if (camAnim) {
      camAnim.t = Math.min(1, camAnim.t + dt / 0.9);
      const k = 1 - Math.pow(1 - camAnim.t, 3); // easeOutCubic
      camera.position.lerpVectors(camAnim.fromPos, camAnim.toPos, k);
      controls.target.lerpVectors(camAnim.fromTarget, camAnim.toTarget, k);
      if (camAnim.t >= 1) camAnim = null;
    }
    controls.update();
    renderer.render(scene, camera);
  }
  tick();

  return {
    setData,
    focusPerson,
    resetView,
    getLayout: () => layout,
    destroy() {
      destroyed = true;
      cancelAnimationFrame(raf);
      observer.disconnect();
      disposeGroup();
      for (const p of textureCache.values()) {
        p.then((t) => t.dispose?.()).catch(() => {});
      }
      textureCache.clear();
      controls.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
