/* 내 페이지 — 오프라인 계층형 페이지 앱
 * 데이터는 이 기기의 브라우저 저장소(IndexedDB)에만 저장됩니다.
 */
(() => {
  'use strict';

  const APP_VERSION = 8;
  const COLORS = [
    { name: '파랑', value: '#2563eb' },
    { name: '초록', value: '#16a34a' },
    { name: '빨강', value: '#dc2626' },
    { name: '주황', value: '#ea580c' },
    { name: '보라', value: '#7c3aed' },
    { name: '분홍', value: '#db2777' },
    { name: '청록', value: '#0d9488' },
    { name: '회색', value: '#475569' },
  ];
  const MAX_IMAGE_SIDE = 1600;
  const BACKUP_FORMAT = 'my-pages-backup';

  // ---------- 저장소 (IndexedDB) ----------
  const DB_NAME = 'my-pages';
  let dbPromise = null;
  function openDB() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
          if (!db.objectStoreNames.contains('images')) db.createObjectStore('images');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  async function idb(storeName, mode, fn) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let result;
      const r = fn(store);
      if (r && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  const kvGet = (k) => idb('kv', 'readonly', (s) => s.get(k));
  const kvSet = (k, v) => idb('kv', 'readwrite', (s) => s.put(v, k));
  const idbImgGet = (k) => idb('images', 'readonly', (s) => s.get(k));
  const idbImgSet = (k, blob) => idb('images', 'readwrite', (s) => s.put(blob, k));
  const idbImgDel = (keys) => idb('images', 'readwrite', (s) => { keys.forEach((k) => s.delete(k)); });
  const idbImgKeys = () => idb('images', 'readonly', (s) => s.getAllKeys());
  const idbImgClear = () => idb('images', 'readwrite', (s) => s.clear());

  // ---------- 저장 폴더 (태블릿의 실제 폴더) ----------
  // 폴더를 고르면 모든 내용이 그 폴더에 저장됩니다:
  //   data.json       ← 페이지 구조와 글
  //   data-prev.json  ← 직전에 정상적으로 열었던 내용 (안전용 사본)
  //   files/          ← 사진과 첨부 파일
  let dir = null;            // 선택한 폴더 (없으면 브라우저 저장소 사용)
  let filesDir = null;
  const folderSupported = typeof window.showDirectoryPicker === 'function';

  async function writeFile(parent, name, data) {
    const fh = await parent.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(data);
    await w.close();
  }
  async function readText(parent, name) {
    try { return await (await (await parent.getFileHandle(name)).getFile()).text(); }
    catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
  }
  async function readFolderState(d) {
    for (const name of ['data.json', 'data-prev.json']) {
      const txt = await readText(d, name);
      if (txt == null) continue;
      try { const s = JSON.parse(txt); if (validState(s)) return s; } catch {}
    }
    return null;
  }
  async function hasPermission(d, ask) {
    const opts = { mode: 'readwrite' };
    if (!d.queryPermission) return true;
    if ((await d.queryPermission(opts)) === 'granted') return true;
    return ask ? (await d.requestPermission(opts)) === 'granted' : false;
  }

  // 화면 쪽에서 쓰는 저장 함수들: 폴더가 있으면 폴더, 없으면 브라우저 저장소
  async function loadState() { return dir ? readFolderState(dir) : kvGet('state'); }
  async function storeState(s) {
    if (dir) await writeFile(dir, 'data.json', JSON.stringify(s));
    else await kvSet('state', s);
  }
  async function imgGet(k) {
    if (!dir) return idbImgGet(k);
    try { return await (await filesDir.getFileHandle(k)).getFile(); }
    catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
  }
  async function imgSet(k, blob) { return dir ? writeFile(filesDir, k, blob) : idbImgSet(k, blob); }
  async function imgDel(keys) {
    if (!dir) return idbImgDel(keys);
    for (const k of keys) { try { await filesDir.removeEntry(k); } catch {} }
  }
  async function imgKeys() {
    if (!dir) return idbImgKeys();
    const keys = [];
    for await (const [name, h] of filesDir.entries()) if (h.kind === 'file') keys.push(name);
    return keys;
  }

  // 파일 이름으로 쓸 수 없는 글자 제거
  function safeName(name) {
    const clean = String(name || '파일').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
    return clean.slice(-80) || '파일';
  }
  const newImageKey = () => uid() + '-사진.jpg';
  const newFileKey = (name) => uid() + '-' + safeName(name);

  // ---------- 상태 ----------
  // state = { version, rootId, nodes: { id: { id, title, color, blocks:[], children:[] } } }
  let state = null;
  let editing = false;
  const imageURLs = new Map(); // imageId -> objectURL

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  function newNode(title, color) {
    return { id: uid(), title, color: color || COLORS[0].value, blocks: [], children: [] };
  }

  function sampleState() {
    const root = newNode('내 페이지');
    root.id = 'root';
    root.blocks.push({ id: uid(), type: 'text', text:
      '오른쪽 위 ✏️ 편집 버튼을 누르면 버튼과 내용을 추가·삭제·수정할 수 있어요.\n' +
      '예시 버튼은 마음껏 지우고 원하는 구조로 바꿔 보세요.' });
    const a = newNode('예시 1', COLORS[0].value);
    a.blocks.push({ id: uid(), type: 'text', text: '하위 페이지예요. 여기에도 글, 사진, 버튼을 넣을 수 있어요.\n편집 모드에서 "+ 사진"을 누르면 사진첩이나 카메라로 사진을 넣을 수 있어요.' });
    const a1 = newNode('예시 1-1', COLORS[4].value);
    a1.blocks.push({ id: uid(), type: 'text', text: '한 단계 더 들어온 페이지예요. 깊이는 제한이 없어요.' });
    a.children.push(a1.id);
    const b = newNode('예시 2', COLORS[1].value);
    b.blocks.push({ id: uid(), type: 'text', text: '내용만 있는 페이지 예시예요.' });
    const c = newNode('예시 3', COLORS[3].value);
    root.children.push(a.id, b.id, c.id);
    const nodes = {};
    [root, a, a1, b, c].forEach((n) => { nodes[n.id] = n; });
    return { version: 1, rootId: 'root', nodes };
  }

  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, 300);
  }
  async function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    try { await storeState(state); }
    catch (e) { await storageProblem(e); }
  }

  // ---------- 경로 (주소의 # 부분) ----------
  // #/id1/id2  →  [root, id1, id2]
  function currentPath() {
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    const path = [state.rootId];
    for (const id of parts) {
      const parent = state.nodes[path[path.length - 1]];
      if (parent && parent.children.includes(id) && state.nodes[id]) path.push(id);
      else break;
    }
    return path;
  }
  function goTo(path) {
    const hash = '#/' + path.slice(1).join('/');
    if (location.hash !== hash) location.hash = hash; else render();
  }

  // ---------- DOM 도우미 ----------
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style') el.style.cssText = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k === 'text') el.textContent = v;
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const $ = (id) => document.getElementById(id);

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { t.hidden = true; }, 2600);
  }

  // ---------- 팝업 ----------
  function modal({ title, body, okText = '확인', okClass = 'primary', cancel = true, onOpen }) {
    return new Promise((resolve) => {
      $('modal-title').textContent = title;
      const b = $('modal-body');
      b.replaceChildren(...(Array.isArray(body) ? body : [body]).filter(Boolean));
      const ok = $('modal-ok'), cn = $('modal-cancel');
      ok.textContent = okText;
      ok.className = 'btn ' + okClass;
      cn.hidden = !cancel;
      $('modal-bg').hidden = false;
      const done = (v) => {
        $('modal-bg').hidden = true;
        ok.onclick = cn.onclick = null;
        resolve(v);
      };
      ok.onclick = () => done(true);
      cn.onclick = () => done(false);
      if (onOpen) onOpen(done);
    });
  }
  const confirmBox = (title, message, okText = '삭제') =>
    modal({ title, body: h('p', { text: message }), okText, okClass: 'danger' });

  async function nodeEditor({ title, name = '', color = COLORS[0].value, showColor = true }) {
    const input = h('input', { type: 'text', value: name, placeholder: '이름', maxlength: '60' });
    let picked = color;
    const swatches = showColor ? h('div', { class: 'swatches' },
      COLORS.map((c) => h('button', {
        class: 'swatch' + (c.value === picked ? ' on' : ''),
        style: 'background:' + c.value, type: 'button', text: c.name,
        onclick: (e) => {
          picked = c.value;
          swatches.querySelectorAll('.swatch').forEach((s) => s.classList.remove('on'));
          e.currentTarget.classList.add('on');
        },
      }))) : null;
    const ok = await modal({
      title, body: [input, swatches], okText: '저장',
      onOpen: (done) => {
        setTimeout(() => { input.focus(); input.select(); }, 50);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(true); });
      },
    });
    if (!ok) return null;
    const v = input.value.trim();
    if (!v) { toast('이름을 입력해 주세요.'); return null; }
    return { name: v, color: picked };
  }

  // ---------- 이미지 ----------
  async function imageURL(imageId) {
    if (imageURLs.has(imageId)) return imageURLs.get(imageId);
    const blob = await imgGet(imageId);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    imageURLs.set(imageId, url);
    return url;
  }

  function loadImageElement(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('사진을 읽을 수 없어요.')); };
      img.src = url;
    });
  }

  async function shrinkImage(file) {
    const img = await loadImageElement(file);
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * scale), hgt = Math.round(img.naturalHeight * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = hgt;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, hgt);
    ctx.drawImage(img, 0, 0, w, hgt);
    return new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('사진 변환 실패'))), 'image/jpeg', 0.85));
  }

  // ---------- 데이터 변경 ----------
  function collectSubtree(id, out = []) {
    const n = state.nodes[id];
    if (!n) return out;
    out.push(id);
    n.children.forEach((c) => collectSubtree(c, out));
    return out;
  }
  const blobKey = (b) => (b.type === 'image' ? b.imageId : b.type === 'file' ? b.fileId : null);
  function imagesOf(ids) {
    const keys = [];
    ids.forEach((id) => (state.nodes[id]?.blocks || []).forEach((b) => { const k = blobKey(b); if (k) keys.push(k); }));
    return keys;
  }
  async function removeImages(imageIds) {
    if (!imageIds.length) return;
    imageIds.forEach((k) => { const u = imageURLs.get(k); if (u) URL.revokeObjectURL(u); imageURLs.delete(k); });
    await imgDel(imageIds);
  }
  async function deleteChild(parent, childId) {
    const ids = collectSubtree(childId);
    const imgs = imagesOf(ids);
    parent.children = parent.children.filter((c) => c !== childId);
    ids.forEach((id) => delete state.nodes[id]);
    save();
    await removeImages(imgs);
  }
  function move(arr, i, d) {
    const j = i + d;
    if (j < 0 || j >= arr.length) return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    save();
    render();
  }

  // ---------- 화면 그리기 ----------
  function render() {
    if (!state) return;
    const path = currentPath();
    const node = state.nodes[path[path.length - 1]];
    const isRoot = path.length === 1;
    document.body.classList.toggle('editing', editing);
    $('btn-edit').setAttribute('aria-pressed', String(editing));
    $('btn-edit').textContent = editing ? '✅ 편집 끝' : '✏️ 편집';
    $('btn-back').disabled = isRoot;
    $('btn-home').disabled = isRoot;
    document.title = state.nodes[state.rootId].title;

    // 경로 표시
    const crumbs = $('crumbs');
    crumbs.replaceChildren();
    if (!isRoot) {
      path.forEach((id, i) => {
        if (i > 0) crumbs.append(h('span', { class: 'sep', text: '›' }));
        const n = state.nodes[id];
        if (i === path.length - 1) crumbs.append(h('span', { text: n.title }));
        else crumbs.append(h('a', { href: '#/' + path.slice(1, i + 1).join('/'), text: n.title }));
      });
    }

    const page = $('page');
    page.replaceChildren(
      h('h1', { class: 'page-title' }, node.title,
        h('button', {
          class: 'tool title-edit', text: '✏️ 제목 수정',
          onclick: async () => {
            const r = await nodeEditor({ title: '제목 수정', name: node.title, color: node.color, showColor: !isRoot });
            if (r) { node.title = r.name; if (!isRoot) node.color = r.color; save(); render(); }
          },
        })),
      ...[renderBlocks(node), renderChildren(node, path)].filter(Boolean),
    );

    if (!editing && node.blocks.length === 0 && node.children.length === 0) {
      page.append(h('div', { class: 'empty-hint', text: '아직 비어 있는 페이지예요.\n오른쪽 위 ✏️ 편집을 눌러 내용이나 버튼을 추가해 보세요.' }));
      page.lastChild.style.whiteSpace = 'pre-line';
    }
  }

  function renderBlocks(node) {
    if (!editing && node.blocks.length === 0) return null;
    const list = node.blocks.map((b, i) => {
      const tools = editing ? h('div', { class: 'block-tools' },
        h('button', { class: 'tool', 'aria-label': '위로', text: '↑', disabled: i === 0, onclick: () => move(node.blocks, i, -1) }),
        h('button', { class: 'tool', 'aria-label': '아래로', text: '↓', disabled: i === node.blocks.length - 1, onclick: () => move(node.blocks, i, 1) }),
        h('button', {
          class: 'tool danger', 'aria-label': '삭제', text: '🗑',
          onclick: async () => {
            const what = b.type === 'image' ? '이 사진을' : b.type === 'file' ? `"${b.name}" 파일을` : '이 글을';
            if (!(await confirmBox('블록 삭제', `${what} 삭제할까요?`))) return;
            node.blocks.splice(node.blocks.indexOf(b), 1);
            save();
            if (blobKey(b)) await removeImages([blobKey(b)]);
            render();
          },
        })) : null;

      if (b.type === 'text') {
        if (editing) {
          const ta = h('textarea', { placeholder: '여기에 글을 입력하세요' });
          ta.value = b.text;
          const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.max(120, ta.scrollHeight + 4) + 'px'; };
          ta.addEventListener('input', () => { b.text = ta.value; save(); grow(); });
          requestAnimationFrame(grow);
          return h('div', { class: 'block' }, ta, tools);
        }
        return h('div', { class: 'block block-text', text: b.text });
      }
      if (b.type === 'file') {
        const canView = !!previewKind(b);
        const actions = h('div', { class: 'file-actions' },
          canView
            ? [h('button', { class: 'btn primary', text: '열기', onclick: () => openViewer(b) }),
               canShareFiles() ? h('button', { class: 'btn', text: '다른 앱', onclick: () => shareFile(b) }) : null]
            : [canShareFiles() ? h('button', { class: 'btn primary', text: '다른 앱으로 열기', onclick: () => shareFile(b) }) : null,
               h('button', { class: canShareFiles() ? 'btn' : 'btn primary', text: '다운로드', onclick: () => downloadFile(b) })]);
        return h('div', { class: 'block block-file' },
          h('div', { class: 'file-row' },
            h('span', { class: 'file-icon', text: fileIcon(b) }),
            h('div', { class: 'file-info' },
              h('div', { class: 'file-name', text: b.name }),
              h('div', { class: 'file-size', text: formatSize(b.size) })),
            actions),
          tools);
      }
      if (b.type === 'image') {
        const img = h('img', { alt: '' });
        imageURL(b.imageId).then((u) => { if (u) img.src = u; else img.alt = '(사진을 찾을 수 없어요)'; });
        return h('div', { class: 'block block-image' }, img, tools);
      }
      return null;
    });

    return h('section', { class: 'section' },
      h('div', { class: 'section-head' },
        h('span', { text: '📝 내용' }),
        node.blocks.length ? h('button', {
          class: 'link-btn', text: '내용 전체 삭제',
          onclick: async () => {
            if (!(await confirmBox('내용 전체 삭제', '이 페이지의 글, 사진, 파일을 모두 삭제할까요?'))) return;
            const imgs = node.blocks.map(blobKey).filter(Boolean);
            node.blocks = [];
            save();
            await removeImages(imgs);
            render();
          },
        }) : null),
      list,
      h('div', { class: 'add-row' },
        h('button', {
          class: 'add-btn', text: '+ 글',
          onclick: () => {
            node.blocks.push({ id: uid(), type: 'text', text: '' });
            save(); render();
            const tas = document.querySelectorAll('.block textarea');
            tas[tas.length - 1]?.focus();
          },
        }),
        h('button', { class: 'add-btn', text: '+ 사진', onclick: () => pickImage(node) }),
        h('button', { class: 'add-btn', text: '+ 파일', onclick: () => pickFiles(node) })),
    );
  }

  function renderChildren(node, path) {
    if (!editing && node.children.length === 0) return null;
    const tiles = node.children.map((cid, i) => {
      const c = state.nodes[cid];
      const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
      return h('div', {
        class: 'tile', role: 'button', tabindex: '0', style: 'background:' + c.color,
        onclick: () => goTo([...path, cid]),
        onkeydown: (e) => { if (e.key === 'Enter') goTo([...path, cid]); },
      },
        h('span', { text: c.title }),
        h('div', { class: 'tile-tools' },
          h('button', { class: 'tool', 'aria-label': '앞으로', text: '◀', disabled: i === 0, onclick: stop(() => move(node.children, i, -1)) }),
          h('button', { class: 'tool', 'aria-label': '뒤로', text: '▶', disabled: i === node.children.length - 1, onclick: stop(() => move(node.children, i, 1)) }),
          h('button', {
            class: 'tool', 'aria-label': '이름·색상 수정', text: '✏️',
            onclick: stop(async () => {
              const r = await nodeEditor({ title: '버튼 수정', name: c.title, color: c.color });
              if (r) { c.title = r.name; c.color = r.color; save(); render(); }
            }),
          }),
          h('button', {
            class: 'tool danger', 'aria-label': '삭제', text: '🗑',
            onclick: stop(async () => {
              const count = collectSubtree(cid).length - 1;
              const msg = `"${c.title}" 버튼을 삭제할까요?` + (count > 0 ? `\n그 아래 페이지 ${count}개도 함께 삭제돼요.` : '\n이 버튼의 페이지 내용도 함께 삭제돼요.');
              if (!(await confirmBox('버튼 삭제', msg))) return;
              await deleteChild(node, cid);
              render();
            }),
          })));
    });

    return h('section', { class: 'section' },
      h('div', { class: 'section-head' },
        h('span', { text: '🔘 버튼' }),
        node.children.length ? h('button', {
          class: 'link-btn', text: '버튼 전체 삭제',
          onclick: async () => {
            const total = node.children.reduce((s, c) => s + collectSubtree(c).length, 0);
            if (!(await confirmBox('버튼 전체 삭제', `이 페이지의 버튼을 모두 삭제할까요?\n그 아래 페이지 ${total}개가 함께 삭제돼요.`))) return;
            for (const cid of [...node.children]) await deleteChild(node, cid);
            render();
          },
        }) : null),
      h('div', { class: 'grid' },
        tiles,
        h('button', {
          class: 'add-btn tile-add', text: '+ 버튼 추가',
          onclick: async () => {
            const nextColor = COLORS[node.children.length % COLORS.length].value;
            const r = await nodeEditor({ title: '새 버튼', color: nextColor });
            if (!r) return;
            const n = newNode(r.name, r.color);
            state.nodes[n.id] = n;
            node.children.push(n.id);
            save(); render();
          },
        })),
    );
  }

  // ---------- 사진 추가 ----------
  let imageTarget = null;
  function pickImage(node) {
    imageTarget = node;
    const input = $('file-image');
    input.value = '';
    input.click();
  }
  $('file-image').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    const node = imageTarget;
    imageTarget = null;
    if (!file || !node) return;
    try {
      toast('사진을 넣는 중…');
      const blob = await shrinkImage(file);
      const imageId = newImageKey();
      await imgSet(imageId, blob);
      node.blocks.push({ id: uid(), type: 'image', imageId });
      save(); render();
      toast('사진을 추가했어요.');
    } catch (err) {
      toast(err.message || '사진을 추가하지 못했어요.');
    }
  });

  // ---------- 파일 첨부 ----------
  function formatSize(n) {
    if (!n && n !== 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }
  function fileIcon(b) {
    const name = (b.name || '').toLowerCase(), t = b.mime || '';
    const ext = name.includes('.') ? name.split('.').pop() : '';
    if (t === 'application/pdf' || ext === 'pdf') return '📕';
    if (t.startsWith('image/')) return '🖼️';
    if (t.startsWith('video/')) return '🎬';
    if (t.startsWith('audio/')) return '🎵';
    if (['xls', 'xlsx', 'csv', 'cell'].includes(ext)) return '📊';
    if (['ppt', 'pptx', 'show'].includes(ext)) return '📽️';
    if (['zip', '7z', 'rar', 'alz', 'egg'].includes(ext)) return '🗜️';
    if (['hwp', 'hwpx', 'doc', 'docx', 'txt', 'rtf', 'odt'].includes(ext)) return '📄';
    return '📎';
  }
  async function fileObject(b) {
    let blob;
    try { blob = await imgGet(b.fileId); }
    catch (e) { toast('파일을 읽지 못했어요: ' + (e.message || e.name)); return null; }
    if (!blob) { toast('파일을 찾을 수 없어요.'); return null; }
    return new File([blob], b.name, { type: b.mime || blob.type || 'application/octet-stream' });
  }
  const canShareFiles = () => typeof navigator.canShare === 'function';
  async function downloadFile(b) {
    const f = await fileObject(b);
    if (!f) return;
    const url = URL.createObjectURL(f);
    const a = h('a', { href: url, download: b.name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast('다운로드 폴더에 저장했어요. 알림이나 "내 파일" 앱에서 열 수 있어요.');
  }
  async function shareFile(b) {
    const f = await fileObject(b);
    if (!f) return;
    if (!navigator.canShare({ files: [f] })) { toast('이 파일은 다른 앱으로 보낼 수 없어요. "다운로드"를 써 주세요.'); return; }
    try { await navigator.share({ files: [f], title: b.name }); }
    catch (e) { if (e.name !== 'AbortError') toast('다른 앱으로 열지 못했어요. "다운로드"를 써 주세요.'); }
  }

  // ---------- 앱 안에서 파일 보기 ----------
  const TEXT_EXT = ['txt', 'csv', 'md', 'json', 'log', 'xml', 'js', 'css', 'ini', 'tsv', 'srt'];
  function previewKind(b) {
    const t = b.mime || '';
    const name = (b.name || '').toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    if (t === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (t === 'text/html' || t === 'application/xhtml+xml' || ['html', 'htm', 'xhtml', 'mht', 'mhtml'].includes(ext)) return ext.startsWith('mht') ? null : 'html';
    if (t.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif'].includes(ext)) return 'image';
    if (t.startsWith('video/') || ['mp4', 'webm', 'mov', 'm4v', 'mkv', '3gp'].includes(ext)) return 'video';
    if (t.startsWith('audio/') || ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'flac', 'opus'].includes(ext)) return 'audio';
    if (t.startsWith('text/') || TEXT_EXT.includes(ext)) return 'text';
    return null;
  }

  let pdfjsLib = null;
  async function loadPdfjs() {
    if (!pdfjsLib) {
      pdfjsLib = await import('./pdfjs/pdf.min.js');
      pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs/pdf.worker.min.js', location.href).href;
    }
    return pdfjsLib;
  }

  const viewer = { open: false, cleanup: [], zoom: 1, onZoom: null, file: null };
  function setZoomButtons(show) { $('v-zoom-in').hidden = $('v-zoom-out').hidden = !show; }

  async function openViewer(b) {
    try { await openViewerInner(b); }
    catch (e) { toast('파일을 열지 못했어요: ' + (e && (e.message || e.name) || e)); }
  }
  async function openViewerInner(b) {
    const kind = previewKind(b);
    const f = await fileObject(b);
    if (!f) return;
    closeViewer();
    viewer.open = true; viewer.zoom = 1; viewer.onZoom = null; viewer.file = b;
    $('v-title').textContent = b.name;
    $('v-share').hidden = !canShareFiles();
    const body = $('v-body');
    body.replaceChildren();
    body.className = 'viewer-body kind-' + kind;
    $('viewer').hidden = false;
    document.body.classList.add('viewing');
    history.pushState({ viewer: true }, '');
    setZoomButtons(kind === 'pdf' || kind === 'image');
    try {
      if (kind === 'image' || kind === 'video' || kind === 'audio') {
        const url = URL.createObjectURL(f);
        viewer.cleanup.push(() => URL.revokeObjectURL(url));
        if (kind === 'image') {
          const img = h('img', { src: url, alt: b.name });
          body.append(img);
          viewer.onZoom = (z) => {
            body.style.display = z === 1 ? '' : 'block';
            img.style.maxWidth = img.style.maxHeight = z === 1 ? '' : 'none';
            img.style.width = z === 1 ? '' : (z * 100) + '%';
          };
        } else {
          const media = h(kind, { src: url, controls: true, playsinline: true, preload: 'metadata' });
          body.append(media);
          viewer.cleanup.push(() => { media.pause(); media.removeAttribute('src'); media.load(); });
        }
      } else if (kind === 'text' || kind === 'html') {
        const big = f.size > 5 * 1024 * 1024;
        const buf = await f.slice(0, 5 * 1024 * 1024).arrayBuffer();
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
        catch { text = new TextDecoder('euc-kr').decode(buf); }
        // 확장자가 없거나 txt여도 내용이 웹페이지면 웹페이지로 보여 줌
        const looksHtml = kind === 'html' || /^\s*(<!--[\s\S]*?-->\s*)*<(!doctype\s+html|html[\s>]|head[\s>]|body[\s>])/i.test(text);
        const showCode = () => {
          body.className = 'viewer-body kind-text';
          body.replaceChildren(h('pre', { class: 'viewer-text', text: big ? text + '\n\n… (파일이 커서 앞부분만 보여요. 전체는 "다른 앱"으로 열어 주세요.)' : text }));
        };
        const showPage = () => {
          // 첨부한 웹페이지는 앱과 분리된 칸(sandbox)에서 열어 앱 데이터에 접근하지 못하게 함
          body.className = 'viewer-body kind-html';
          const frame = h('iframe', { class: 'viewer-html', title: b.name, sandbox: 'allow-scripts allow-forms allow-popups allow-modals' });
          frame.srcdoc = text;
          body.replaceChildren(frame);
        };
        if (looksHtml) {
          let asPage = true;
          const btn = $('v-mode');
          btn.hidden = false;
          btn.textContent = '코드 보기';
          btn.onclick = () => { asPage = !asPage; btn.textContent = asPage ? '코드 보기' : '페이지 보기'; (asPage ? showPage : showCode)(); };
          viewer.cleanup.push(() => { btn.hidden = true; btn.onclick = null; });
          showPage();
        } else showCode();
      } else if (kind === 'pdf') {
        await renderPdf(f, body);
      }
    } catch (e) {
      body.replaceChildren(h('div', { class: 'viewer-msg', text: '이 파일을 앱 안에서 열지 못했어요.\n위쪽 "다른 앱" 또는 "다운로드"로 열어 주세요.\n\n(오류: ' + (e && (e.message || e.name) || e) + ')' }));
    }
  }

  async function renderPdf(f, body) {
    const msg = h('div', { class: 'viewer-msg', text: 'PDF를 여는 중…' });
    body.append(msg);
    const lib = await loadPdfjs();
    const base = new URL('pdfjs/', location.href).href;
    const task = lib.getDocument({
      data: new Uint8Array(await f.arrayBuffer()),
      cMapUrl: base + 'cmaps/', cMapPacked: true,
      standardFontDataUrl: base + 'standard_fonts/',
      wasmUrl: base + 'wasm/', iccUrl: base + 'iccs/',
    });
    viewer.cleanup.push(() => task.destroy());
    const pdf = await task.promise;
    msg.remove();
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const vp1 = page.getViewport({ scale: 1 });
      const box = h('div', { class: 'pdf-page' });
      box.dataset.i = i - 1;
      body.append(box);
      pages.push({ page, w: vp1.width, h: vp1.height, box, canvas: null, task: null, scale: 0 });
    }
    const pageScale = (p) => ((body.clientWidth - 24) / p.w) * viewer.zoom;
    const layout = () => pages.forEach((p) => {
      const s = pageScale(p);
      p.box.style.width = Math.floor(p.w * s) + 'px';
      p.box.style.height = Math.floor(p.h * s) + 'px';
    });
    const draw = (p) => {
      const s = pageScale(p);
      if (p.canvas && Math.abs(p.scale - s) < 0.001) return;
      if (p.task) p.task.cancel();
      const vp = p.page.getViewport({ scale: s });
      let dpr = window.devicePixelRatio || 1;
      const maxPx = 16 * 1024 * 1024;
      if (vp.width * vp.height * dpr * dpr > maxPx) dpr = Math.sqrt(maxPx / (vp.width * vp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = Math.floor(vp.width) + 'px';
      canvas.style.height = Math.floor(vp.height) + 'px';
      p.scale = s;
      p.task = p.page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
      p.task.promise.then(() => {
        p.task = null;
        if (p.canvas) p.canvas.width = 0;
        p.box.replaceChildren(canvas);
        p.canvas = canvas;
      }).catch(() => {});
    };
    const free = (p) => {
      if (p.task) { p.task.cancel(); p.task = null; }
      if (p.canvas) { p.canvas.width = 0; p.canvas = null; p.box.replaceChildren(); }
      p.scale = 0;
    };
    const visible = new Set();
    const io = new IntersectionObserver((entries) => entries.forEach((en) => {
      const p = pages[+en.target.dataset.i];
      if (en.isIntersecting) { visible.add(p); draw(p); } else { visible.delete(p); free(p); }
    }), { root: body, rootMargin: '1200px 0px' });
    layout();
    pages.forEach((p) => io.observe(p.box));
    viewer.onZoom = () => { layout(); visible.forEach(draw); };
    const onResize = () => viewer.onZoom();
    window.addEventListener('resize', onResize);
    viewer.cleanup.push(() => { io.disconnect(); window.removeEventListener('resize', onResize); pages.forEach(free); });
  }

  function closeViewer() {
    if (!viewer.open) return;
    viewer.open = false;
    viewer.cleanup.splice(0).forEach((fn) => { try { fn(); } catch {} });
    $('v-body').replaceChildren();
    $('viewer').hidden = true;
    document.body.classList.remove('viewing');
  }
  function zoomBy(factor) {
    viewer.zoom = Math.min(5, Math.max(0.5, viewer.zoom * factor));
    if (Math.abs(viewer.zoom - 1) < 0.05) viewer.zoom = 1;
    if (viewer.onZoom) viewer.onZoom(viewer.zoom);
  }
  $('v-close').addEventListener('click', () => { if (history.state?.viewer) history.back(); else closeViewer(); });
  $('v-zoom-in').addEventListener('click', () => zoomBy(1.25));
  $('v-zoom-out').addEventListener('click', () => zoomBy(0.8));
  $('v-share').addEventListener('click', () => viewer.file && shareFile(viewer.file));
  $('v-down').addEventListener('click', () => viewer.file && downloadFile(viewer.file));
  window.addEventListener('popstate', () => { if (viewer.open) closeViewer(); });

  let fileTarget = null;
  function pickFiles(node) {
    fileTarget = node;
    const input = $('file-any');
    input.value = '';
    input.click();
  }
  $('file-any').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    const node = fileTarget;
    fileTarget = null;
    if (!files.length || !node) return;
    let added = 0;
    const failed = [];
    for (const f of files) {
      try {
        toast(`파일을 넣는 중… (${added + 1}/${files.length})`);
        const fileId = newFileKey(f.name);
        await imgSet(fileId, f);
        let mime = f.type;
        if (!previewKind({ name: f.name, mime }) || mime === 'text/plain') {
          // 종류를 모르는 파일은 앞부분을 보고 웹페이지인지 확인
          const head = await f.slice(0, 2048).text().catch(() => '');
          if (/^\s*(<!--[\s\S]*?-->\s*)*<(!doctype\s+html|html[\s>]|head[\s>]|body[\s>])/i.test(head)) mime = 'text/html';
        }
        node.blocks.push({ id: uid(), type: 'file', fileId, name: f.name, mime, size: f.size });
        added++;
      } catch (err) {
        failed.push(f.name);
      }
    }
    save(); render();
    if (failed.length) toast(`넣지 못한 파일: ${failed.join(', ')} (태블릿 저장 공간이 부족할 수 있어요)`);
    else if (added) toast(`파일 ${added}개를 추가했어요.`);
  });

  // ---------- 백업 ----------
  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }
  async function dataURLToBlob(url) {
    const res = await fetch(url);
    return res.blob();
  }
  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }

  async function exportBackup() {
    try {
      await flushSave();
      toast('백업 파일을 만드는 중…');
      const images = {};
      for (const id of imagesOf(Object.keys(state.nodes))) {
        const blob = await imgGet(id);
        if (blob) images[id] = await blobToDataURL(blob);
      }
      const data = { format: BACKUP_FORMAT, version: 1, savedAt: new Date().toISOString(), state, images };
      const file = new Blob([JSON.stringify(data)], { type: 'application/json' });
      const name = `내페이지-백업-${stamp()}.json`;
      const a = h('a', { href: URL.createObjectURL(file), download: name });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      toast(`"${name}" 파일을 다운로드 폴더에 저장했어요.`);
    } catch (e) {
      toast('백업에 실패했어요: ' + e.message);
    }
  }

  function validState(s) {
    if (!s || typeof s !== 'object' || !s.nodes || !s.rootId || !s.nodes[s.rootId]) return false;
    return Object.values(s.nodes).every((n) => n && typeof n.title === 'string' && Array.isArray(n.blocks) && Array.isArray(n.children));
  }

  async function importBackup(file) {
    let data;
    try { data = JSON.parse(await file.text()); } catch { toast('백업 파일을 읽을 수 없어요.'); return; }
    if (data?.format !== BACKUP_FORMAT || !validState(data.state)) { toast('이 앱의 백업 파일이 아니에요.'); return; }
    const when = data.savedAt ? new Date(data.savedAt).toLocaleString('ko-KR') : '알 수 없음';
    const ok = await confirmBox('백업 불러오기',
      `백업 시각: ${when}\n\n지금 기기에 있는 내용은 모두 지워지고 백업 내용으로 바뀌어요. 계속할까요?`, '불러오기');
    if (!ok) return;
    try {
      // 1) 사진을 새 키로 먼저 저장 (실패해도 기존 데이터는 그대로)
      const imgs = data.images || {};
      const blobs = {};
      for (const [id, url] of Object.entries(imgs)) blobs[id] = await dataURLToBlob(url);
      const oldKeys = await imgKeys();
      for (const [id, blob] of Object.entries(blobs)) await imgSet(id, blob);
      // 2) 상태 교체
      state = data.state;
      await flushSave();
      // 3) 백업에 없는 옛 사진 정리
      const keep = new Set(Object.keys(blobs));
      await removeImages(oldKeys.filter((k) => !keep.has(k)));
      imageURLs.forEach((u) => URL.revokeObjectURL(u));
      imageURLs.clear();
      editing = false;
      goTo([state.rootId]);
      toast('백업을 불러왔어요.');
    } catch (e) {
      toast('불러오기에 실패했어요: ' + e.message);
    }
  }

  function showAbout() {
    const lines = [
      '• 버튼을 누르면 하위 페이지로 이동해요. ← 뒤로, 🏠 메인으로 돌아갈 수 있어요.',
      '• ✏️ 편집을 켜면 버튼(추가·삭제·이름·색상·순서)과 내용(글·사진·파일)을 고칠 수 있어요.',
      '• 사진·PDF·HTML·동영상·음악·글 파일은 "열기"를 누르면 앱 안에서 바로 보여요. 한글·워드·엑셀 같은 파일은 "다른 앱으로 열기"로 해당 앱에서 열어요.',
      '• 모든 내용은 처음에 고른 태블릿 폴더에 자동 저장돼요. 인터넷에 올라가지 않아요.',
      '• Chrome 데이터를 지워도 폴더는 남아요. 앱이 폴더를 다시 물으면 같은 폴더를 고르면 돼요.',
      '• 저장 폴더는 지우거나 옮기지 마세요. ⋮ 메뉴 → 📁 저장 폴더에서 확인할 수 있어요.',
      '• 다른 태블릿으로 옮길 때는 백업 파일을 옮긴 뒤 "백업 파일 불러오기"를 쓰세요.',
    ];
    lines.push('앱 버전: ' + APP_VERSION);
    modal({ title: '사용법', body: lines.map((t) => h('p', { text: t })), okText: '닫기', cancel: false });
  }

  // ---------- 이벤트 ----------
  $('btn-edit').addEventListener('click', () => { editing = !editing; flushSave(); render(); });
  $('btn-back').addEventListener('click', () => { const p = currentPath(); if (p.length > 1) goTo(p.slice(0, -1)); });
  $('btn-home').addEventListener('click', () => goTo([state.rootId]));
  $('btn-menu').addEventListener('click', (e) => { e.stopPropagation(); $('menu').hidden = !$('menu').hidden; });
  document.addEventListener('click', (e) => { if (!$('menu').contains(e.target)) $('menu').hidden = true; });
  $('menu').addEventListener('click', (e) => {
    const act = e.target.closest('button')?.dataset.act;
    $('menu').hidden = true;
    if (act === 'export') exportBackup();
    else if (act === 'import') { const i = $('file-backup'); i.value = ''; i.click(); }
    else if (act === 'about') showAbout();
    else if (act === 'folder') showFolderInfo();
  });
  $('file-backup').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) importBackup(f); });
  window.addEventListener('hashchange', render);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && saveTimer) flushSave(); });

  // ---------- 저장 폴더 연결 ----------
  function folderScreen({ title, lines, button, onClick, extra }) {
    $('btn-back').disabled = $('btn-home').disabled = true;
    $('btn-edit').hidden = true;
    $('crumbs').replaceChildren();
    $('page').replaceChildren(h('div', { class: 'setup' },
      h('h1', { text: title }),
      lines.map((t) => h('p', { text: t })),
      h('button', { class: 'btn primary big', text: button, onclick: onClick }),
      extra || null));
  }

  // 폴더를 열어 사용 시작. 폴더에 내용이 있으면 불러오고, 비어 있으면 지금 내용을 옮겨 넣음
  async function useFolder(d, { fromState } = {}) {
    const files = await d.getDirectoryHandle('files', { create: true });
    const existing = await readFolderState(d);
    if (existing) {
      dir = d; filesDir = files; state = existing;
      await writeFile(dir, 'data-prev.json', JSON.stringify(state));
    } else {
      // 지금 내용(브라우저 저장소 또는 다른 폴더)을 새 폴더로 복사
      const src = fromState || state || (await kvGet('state').catch(() => null));
      const base = validState(src) ? src : sampleState();
      const copy = JSON.parse(JSON.stringify(base));
      const oldGet = dir ? (k) => imgGet(k) : idbImgGet;
      const moved = [];
      let n = 0;
      const blocks = Object.values(copy.nodes).flatMap((nd) => nd.blocks);
      const withBlob = blocks.filter((b) => blobKey(b));
      for (const b of withBlob) {
        toast(`폴더로 옮기는 중… (${++n}/${withBlob.length})`);
        const blob = await oldGet(blobKey(b));
        if (!blob) continue;
        const key = b.type === 'image' ? newImageKey() : newFileKey(b.name);
        await writeFile(files, key, blob);
        if (b.type === 'image') b.imageId = key; else b.fileId = key;
        moved.push(key);
      }
      await writeFile(d, 'data.json', JSON.stringify(copy));
      const check = await readFolderState(d);
      if (!check) throw new Error('폴더에 저장한 내용을 다시 읽지 못했어요.');
      const wasBrowser = !dir;
      dir = d; filesDir = files; state = copy;
      // 브라우저 저장소에 있던 사본은 폴더로 옮겼으니 정리 (공간 확보)
      if (wasBrowser) { try { await kvSet('state', null); await idbImgClear(); } catch {} }
    }
    await kvSet('dir', d);
    imageURLs.forEach((u) => URL.revokeObjectURL(u));
    imageURLs.clear();
    $('btn-edit').hidden = false;
    editing = false;
    if (location.hash) goTo([state.rootId]); else render();
  }

  async function pickFolder(opts) {
    let d;
    try {
      d = await window.showDirectoryPicker({ id: 'my-pages', mode: 'readwrite', startIn: 'documents' });
    } catch (e) {
      if (e.name !== 'AbortError') toast('폴더를 열지 못했어요: ' + e.message);
      return false;
    }
    try {
      if (!(await hasPermission(d, true))) { toast('폴더에 저장할 수 있게 허용해 주세요.'); return false; }
      await useFolder(d, opts);
      try { await kvSet('mode', 'folder'); } catch {}
      toast(`"${d.name}" 폴더에 저장하고 있어요.`);
      return true;
    } catch (e) {
      toast('폴더를 쓸 수 없어요: ' + e.message);
      return false;
    }
  }

  function showChooseFolder() {
    folderScreen({
      title: '📁 저장 폴더 선택',
      lines: [
        '글, 사진, 파일을 저장할 태블릿 폴더를 골라 주세요. (예: 내 파일 → 문서 → 새 폴더 "내페이지")',
        '폴더에 저장하면 Chrome 데이터를 지워도 내용이 남아요.',
        '전에 쓰던 폴더를 고르면 그 내용을 그대로 불러와요.',
      ],
      button: '폴더 선택',
      onClick: () => pickFolder(),
      extra: h('button', {
        class: 'link-btn plain', text: '폴더 없이 쓰기 (Chrome 데이터를 지우면 사라져요)',
        onclick: async () => {
          try { await kvSet('mode', 'browser'); } catch {}
          $('btn-edit').hidden = false;
          await startBrowserStorage();
        },
      }),
    });
  }

  function showReconnect(d) {
    folderScreen({
      title: '📁 폴더 연결',
      lines: [`"${d.name}" 폴더에 다시 접근할 수 있게 허용해 주세요.`],
      button: '허용하기',
      onClick: async () => {
        try {
          if (await hasPermission(d, true)) await useFolder(d);
          else toast('허용하지 않으면 내용을 열 수 없어요.');
        } catch (e) {
          toast('폴더를 찾을 수 없어요. 폴더를 다시 골라 주세요.');
          showChooseFolder();
        }
      },
      extra: h('button', { class: 'link-btn plain', text: '다른 폴더 고르기', onclick: () => pickFolder() }),
    });
  }

  let problemShown = false;
  async function storageProblem(e) {
    if (!dir) { toast('저장에 실패했어요: ' + e.message); return; }
    if (problemShown) return;
    problemShown = true;
    const ok = await modal({
      title: '폴더에 저장하지 못했어요',
      body: h('p', { text: `"${dir.name}" 폴더에 접근할 수 없어요.\n허용하기를 누르면 다시 연결하고 저장해요.` }),
      okText: '허용하기',
    });
    problemShown = false;
    if (ok && (await hasPermission(dir, true).catch(() => false))) {
      try { await storeState(state); toast('저장했어요.'); return; } catch (e2) { e = e2; }
    }
    toast('저장하지 못했어요. 폴더가 있는지 확인해 주세요.');
  }

  async function showFolderInfo() {
    const body = folderSupported
      ? [h('p', { text: dir ? `지금 저장 폴더: "${dir.name}"\n\n폴더 안에 data.json(구조와 글)과 files 폴더(사진·파일)가 있어요. 이 폴더를 지우거나 옮기지 마세요.` : '지금은 브라우저 안에 저장하고 있어요.' }),
         h('p', { text: '다른 폴더를 고르면: 빈 폴더면 지금 내용을 그 폴더로 복사하고, 이 앱의 내용이 있는 폴더면 그 내용을 불러와요.' })]
      : [h('p', { text: '이 브라우저는 폴더 저장을 지원하지 않아 브라우저 안에 저장하고 있어요. Chrome을 최신 버전으로 업데이트해 주세요.' })];
    const ok = await modal({ title: '📁 저장 폴더', body, okText: folderSupported ? (dir ? '다른 폴더 고르기' : '폴더 고르기') : '확인', cancel: folderSupported });
    if (ok && folderSupported) { await flushSave(); await pickFolder({ fromState: state }); }
  }

  // ---------- 시작 ----------
  async function startBrowserStorage() {
    try {
      const saved = await kvGet('state');
      state = validState(saved) ? saved : sampleState();
      if (!validState(saved)) await kvSet('state', state);
    } catch (e) {
      state = sampleState();
      toast('저장소를 열 수 없어요. 내용이 저장되지 않을 수 있어요.');
    }
    render();
  }

  async function start() {
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    if (!folderSupported) { await startBrowserStorage(); return; }
    let d = null;
    try { d = await kvGet('dir'); } catch {}
    if (!d) {
      let mode = null;
      try { mode = await kvGet('mode'); } catch {}
      if (mode === 'browser') await startBrowserStorage(); else showChooseFolder();
      return;
    }
    try {
      if (await hasPermission(d, false)) { await useFolder(d); return; }
    } catch (e) { showChooseFolder(); return; }
    showReconnect(d);
  }
  start();
})();
