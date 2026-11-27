import { normalizeMargins } from "./margins.js";
import { createTouchRemoteReader, touchscreenUsage } from "./touch-remote.js";
(() => {
  "use strict";

  const STORAGE_KEY = "cueweave-teleprompter-v4";
  const LOCAL_VIEW_KEY = "cueweave-local-view-v4";
  const GAMEPAD_BINDINGS_KEY = "cueweave-gamepad-bindings-v1";
  const REMOTE_ACTIONS = [
    { id: "scrollUp", label: "向上滚动", defaults: [0, 12] },
    { id: "scrollDown", label: "向下滚动", defaults: [1, 13] },
    { id: "togglePlayback", label: "播放 / 暂停", run: togglePlayback },
    { id: "play", label: "开始播放", run: () => { if (!isPlaying) togglePlayback(); } },
    { id: "pause", label: "暂停播放", run: () => { if (isPlaying) togglePlayback(); } },
    { id: "speedUp", label: "加快速度", run: () => changeSpeed(5) },
    { id: "speedDown", label: "减慢速度", run: () => changeSpeed(-5) },
    { id: "backToTop", label: "回到开头", run: backToTop },
    { id: "reverseScroll", label: "翻转滚动方向", run: toggleScrollDirection },
    { id: "focus", label: "切换专注模式", run: toggleFocus },
    { id: "mirrorHorizontal", label: "左右镜像", run: () => toggleMirror("mirrorHorizontal") },
    { id: "mirrorVertical", label: "上下镜像", run: () => toggleMirror("mirrorVertical") }
  ];
  const GAMEPAD_BUTTON_LABELS = ["A", "B", "X", "Y", "LB", "RB", "LT", "RT", "返回键", "菜单键",
    "左摇杆按键", "右摇杆按键", "方向键 ↑", "方向键 ↓", "方向键 ←", "方向键 →", "主键"];
  const DRAFT_DB_NAME = "cueweave-drafts-v4";
  const MAX_DRAFT_HISTORY = 10;
  const DEFAULT_SCRIPT = `大家好，欢迎使用 CueWeave 多端同步提词器。

它可以让电脑、手机和平板加入同一个房间，实时同步文稿、排版、滚动速度和播放进度。

你可以用电脑展示提词画面，用手机调整文字或控制播放，也可以把平板设为纯显示设备。

创建房间后，其他设备扫描二维码或打开邀请网址，就能自动加入，无需再输入房间号。

现在，你可以按下空格键开始滚动，并在不同设备上体验自然、平滑的实时同步。`;
  const defaults = {
    script: DEFAULT_SCRIPT,
    fontSize: 58,
    lineHeight: 1.5,
    letterSpacing: 1,
    contentWidth: 76,
    marginLeft: 12, marginRight: 12, marginsLinked: true,
    backgroundColor: "#07090d",
    textColor: "#f5f1e9",
    guideColor: "#ff6b4a",
    guidePosition: 46,
    showGuide: true,
    mirrorHorizontal: false,
    mirrorVertical: false,
    reverseScroll: false,
    scrollSpeed: 45,
    focusMode: false
  };

  const $ = (id) => document.getElementById(id);
  const elements = {
    appShell: $("appShell"), scriptInput: $("scriptInput"), promptContent: $("promptContent"),
    stage: $("prompterStage"), stageEmpty: $("stageEmpty"), guideLine: $("guideLine"),
    charCount: $("charCount"), saveState: $("saveState"), playButton: $("playButton"),
    playTitle: $("playTitle"), mirrorBadge: $("mirrorBadge"), visualAid: $("visualAid"),
    aidTitle: $("aidTitle"), aidValue: $("aidValue"), aidTip: $("aidTip"),
    stageWrap: $("stageWrap"), inlineEditButton: $("inlineEditButton"), inlineEditHint: $("inlineEditHint"),
    editorToggle: $("editorToggle"), editorDialog: $("editorDialog"), closeEditorButton: $("closeEditorButton"),
    appearanceButton: $("appearanceButton"), appearancePopover: $("appearancePopover"),
    followRoomMirror: $("followRoomMirror"), displayFollowMirror: $("displayFollowMirror"),
    displayMirrorHorizontal: $("displayMirrorHorizontal"), displayMirrorVertical: $("displayMirrorVertical"),
    exitImmersiveButton: $("exitImmersiveButton"), exitImmersiveLabel: $("exitImmersiveLabel")
  };

  const controlIds = ["fontSize", "lineHeight", "letterSpacing", "marginLeft", "marginRight", "guidePosition", "scrollSpeed"];
  const colorIds = ["backgroundColor", "textColor", "guideColor"];
  let state = loadState();
  let localView = loadLocalView();
  let isPlaying = false;
  let lastFrameTime = 0;
  let animationFrame = null;
  let saveTimer = null;
  let aidTimer = null;
  let isInlineEditing = false;
  let applyingRemoteState = false;
  let applyingRemotePlayback = false;
  let ownsPlaybackClock = false;
  let focusEnabledForFullscreen = false;
  let remotePlaybackAnchor = null;
  let preciseScrollTop = null;
  let lastProgressBroadcast = 0;
  let manualProgressTimer = null;
  let manualScrollActive = false;
  let manualScrollChanged = false;
  let manualScrollResumeTimer = null;
  let lastManualProgressBroadcast = 0;
  let remoteManualTarget = null;
  let lastRemoteScrollWriteAt = 0;
  let draftBackupTimer = null;
  let draftHistory = [];
  let wakeLock = null;
  let renderTimer = null;
  let persistenceFailed = false;
  let draftDbPromise = null;
  const segmenter = window.Intl?.Segmenter ? new Intl.Segmenter("zh-CN", { granularity: "grapheme" }) : null;
  const sync = window.teleprompterSync;
  const sharedStateKeys = Object.keys(defaults).filter((key) => key !== "focusMode");
  const REFERENCE_STAGE_WIDTH = 1000;

  function loadState() {
    try {
      const stored = localStorage.getItem(STORAGE_KEY) || "{}";
      const loaded = { ...defaults, ...JSON.parse(stored), focusMode: false };
      delete loaded.innerPadding;
      delete loaded.outerMargin;
      delete loaded.editorCollapsed;
      return { ...loaded, ...normalizeMargins(JSON.parse(stored)) };
    } catch {
      return { ...defaults };
    }
  }

  function loadLocalView() {
    try {
      return {
        followRoomMirror: true,
        mirrorHorizontal: false,
        mirrorVertical: false,
        ...JSON.parse(localStorage.getItem(LOCAL_VIEW_KEY) || "{}")
      };
    } catch {
      return { followRoomMirror: true, mirrorHorizontal: false, mirrorVertical: false };
    }
  }

  function saveLocalView() {
    try { localStorage.setItem(LOCAL_VIEW_KEY, JSON.stringify(localView)); } catch {}
  }

  function draftDatabase() {
    if (!window.indexedDB) return Promise.reject(new Error("当前浏览器不支持稿件数据库"));
    if (draftDbPromise) return draftDbPromise;
    draftDbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DRAFT_DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("drafts", { keyPath: "id" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return draftDbPromise;
  }

  async function loadDraftHistory() {
    try {
      const db = await draftDatabase();
      const drafts = await new Promise((resolve, reject) => {
        const request = db.transaction("drafts").objectStore("drafts").getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      draftHistory = drafts.sort((a, b) => b.savedAt - a.savedAt).slice(0, MAX_DRAFT_HISTORY);
      renderDraftHistory();
    } catch { draftHistory = []; }
  }

  function renderDraftHistory() {
    const select = $("draftHistorySelect");
    const selected = select.value;
    select.replaceChildren(new Option("本机备份", ""));
    draftHistory.forEach((draft) => {
      const time = new Date(draft.savedAt).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
      select.add(new Option(`${draft.reason} · ${time}`, draft.id));
    });
    select.value = draftHistory.some((draft) => draft.id === selected) ? selected : "";
    $("restoreDraftButton").disabled = !select.value || !hasPermission("editScript");
  }

  async function backupDraft(reason, script = state.script) {
    const content = String(script || "").slice(0, 100_000);
    if (!content.trim() || draftHistory[0]?.script === content) return;
    draftHistory.unshift({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, savedAt: Date.now(), reason, script: content });
    const removedDrafts = draftHistory.slice(MAX_DRAFT_HISTORY);
    draftHistory = draftHistory.slice(0, MAX_DRAFT_HISTORY);
    try {
      const db = await draftDatabase();
      const transaction = db.transaction("drafts", "readwrite");
      const store = transaction.objectStore("drafts");
      store.put(draftHistory[0]);
      removedDrafts.forEach((draft) => store.delete(draft.id));
      await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
      });
    } catch {
      persistenceFailed = true;
      updateSaveStatus("本机备份失败", true);
    }
    renderDraftHistory();
  }

  function scheduleDraftBackup() {
    window.clearTimeout(draftBackupTimer);
    draftBackupTimer = window.setTimeout(() => backupDraft("自动备份"), 30_000);
  }

  function updateSaveStatus(text, failed = false) {
    elements.saveState.innerHTML = `<i></i> ${text}`;
    elements.saveState.classList.toggle("error", failed);
  }

  function persistLocalState() {
    window.clearTimeout(saveTimer);
    saveTimer = null;
    const persistentState = { ...state, focusMode: false };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(persistentState));
      persistenceFailed = false;
      updateSaveStatus(sync?.room ? "本机已保存 · 等待同步" : "本机已保存");
      return true;
    } catch {
      persistenceFailed = true;
      updateSaveStatus("本机保存失败，请导出文稿", true);
      return false;
    }
  }

  function saveState(changedKeys = sharedStateKeys) {
    window.clearTimeout(saveTimer);
    updateSaveStatus("正在保存");
    saveTimer = window.setTimeout(persistLocalState, 280);
    if (changedKeys.includes("script")) scheduleDraftBackup();
    if (!applyingRemoteState && sync) {
      const patch = {};
      changedKeys.forEach((key) => { if (sharedStateKeys.includes(key)) patch[key] = state[key]; });
      sync.sendStatePatch(patch);
    }
  }

  function setRangeProgress(input) {
    const min = Number(input.min);
    const max = Number(input.max);
    const value = Number(input.value);
    input.style.setProperty("--range-progress", `${((value - min) / (max - min)) * 100}%`);
  }

  function updateOutputs() {
    $("fontSizeValue").value = `${state.fontSize}px`;
    $("lineHeightValue").value = Number(state.lineHeight).toFixed(2).replace(/0$/, "");
    $("letterSpacingValue").value = `${state.letterSpacing}px`;
    ["marginLeft", "marginRight"].forEach((id) => { $(`${id}Value`).value = `${state[id]}%`; });
    $("marginSummary").textContent = `${state.marginLeft}% / ${state.marginRight}%`;
    $("marginsLinked").checked = state.marginsLinked;
    $("guidePositionValue").value = `${state.guidePosition}%`;
    $("scrollSpeedValue").value = `${state.scrollSpeed}`;
    colorIds.forEach((id) => { $(`${id}Value`).textContent = state[id].toUpperCase(); });
  }

  function applyState() {
    Object.assign(state, normalizeMargins(state));
    elements.scriptInput.value = state.script;
    ["marginLeft", "marginRight"].forEach((id) => {
      $(id).max = state.marginsLinked ? 30 : 60 - state[id === "marginLeft" ? "marginRight" : "marginLeft"];
      setRangeProgress($(id));
    });
    controlIds.forEach((id) => { $(id).value = state[id]; setRangeProgress($(id)); });
    colorIds.forEach((id) => { $(id).value = state[id]; });
    $("showGuide").checked = state.showGuide;
    $("reverseScroll").setAttribute("aria-pressed", String(state.reverseScroll));
    document.documentElement.style.setProperty("--prompt-line-height", state.lineHeight);
    document.documentElement.style.setProperty("--prompt-width", `${state.contentWidth}%`);
    document.documentElement.style.setProperty("--stage-background", state.backgroundColor);
    document.documentElement.style.setProperty("--stage-text", state.textColor);
    document.documentElement.style.setProperty("--guide-color", state.guideColor);
    document.documentElement.style.setProperty("--guide-position", `${state.guidePosition}%`);
    document.documentElement.style.setProperty("--prompt-margin-left", `${state.marginLeft}%`);
    applyResponsiveLayout();
    elements.guideLine.classList.toggle("hidden", !state.showGuide);
    elements.appShell.classList.toggle("focus-mode", state.focusMode);
    if (isInlineEditing) updateScriptMeta();
    else renderScript();
    updateMirror();
    updateOutputs();
  }

  function renderScript() {
    elements.promptContent.replaceChildren();
    elements.promptContent.classList.add("unified-layout");
    const fragment = document.createDocumentFragment();
    const lines = unifiedLines(state.script);
    const renderedLines = state.reverseScroll && !isInlineEditing ? [...lines].reverse() : lines;
    renderedLines.forEach((line, index) => {
      const row = document.createElement("span");
      row.className = "prompt-line";
      row.dataset.line = String(state.reverseScroll && !isInlineEditing ? lines.length - index - 1 : index);
      row.textContent = line || "\u00a0";
      fragment.append(row);
    });
    elements.promptContent.append(fragment);
    updateScriptMeta();
  }

  function applyResponsiveLayout() {
    const stageWidth = elements.stage.clientWidth || REFERENCE_STAGE_WIDTH;
    const stageHeight = elements.stage.clientHeight || window.innerHeight;
    const supportsContainerUnits = window.CSS?.supports?.("font-size", "1cqw");
    document.documentElement.style.setProperty(
      "--prompt-font-size",
      supportsContainerUnits ? `${state.fontSize / 10}cqw` : `${state.fontSize * stageWidth / REFERENCE_STAGE_WIDTH}px`
    );
    document.documentElement.style.setProperty(
      "--prompt-letter-spacing",
      supportsContainerUnits ? `${state.letterSpacing / 10}cqw` : `${state.letterSpacing * stageWidth / REFERENCE_STAGE_WIDTH}px`
    );
    const guidePosition = isVerticallyMirrored() ? 100 - state.guidePosition : state.guidePosition;
    document.documentElement.style.setProperty("--prompt-padding-top", `${stageHeight * guidePosition / 100}px`);
    document.documentElement.style.setProperty("--prompt-padding-bottom", `${stageHeight * (100 - guidePosition) / 100}px`);
  }

  function graphemes(text) {
    if (segmenter) {
      return [...segmenter.segment(text)].map((part) => part.segment);
    }
    return Array.from(text);
  }

  function glyphUnits(glyph) {
    return /^[\x00-\xff]$/.test(glyph) ? (glyph === " " ? 0.4 : 0.55) : 1;
  }

  function unifiedLines(script) {
    const advance = Math.max(1, state.fontSize + state.letterSpacing);
    const unitsPerLine = Math.max(4, (REFERENCE_STAGE_WIDTH * state.contentWidth / 100) / advance);
    const lines = [];
    String(script).replace(/\r\n?/g, "\n").split("\n").forEach((paragraph) => {
      if (!paragraph) {
        lines.push("");
        return;
      }
      let line = "";
      let used = 0;
      graphemes(paragraph).forEach((glyph) => {
        const units = glyphUnits(glyph);
        if (line && used + units > unitsPerLine) {
          lines.push(line);
          line = "";
          used = 0;
        }
        line += glyph;
        used += units;
      });
      lines.push(line);
    });
    return lines.length ? lines : [""];
  }

  function scheduleScriptRender() {
    window.clearTimeout(renderTimer);
    renderTimer = window.setTimeout(renderScript, 120);
  }

  function updateScriptMeta() {
    const length = state.script.replace(/\s/g, "").length;
    elements.charCount.textContent = `${length.toLocaleString("zh-CN")} 字`;
    elements.stageEmpty.classList.toggle("hidden", state.script.trim().length > 0);
  }

  function isVerticallyMirrored() {
    return !isInlineEditing && (localView.followRoomMirror ? state.mirrorVertical : localView.mirrorVertical);
  }

  function updateMirror() {
    const horizontal = localView.followRoomMirror ? state.mirrorHorizontal : localView.mirrorHorizontal;
    const vertical = localView.followRoomMirror ? state.mirrorVertical : localView.mirrorVertical;
    const x = !isInlineEditing && horizontal ? -1 : 1;
    const y = isVerticallyMirrored() ? -1 : 1;
    // 翻转视口才能同时反转文字的可见移动方向，并保留文稿行顺序。
    elements.stage.style.transform = `scaleY(${y})`;
    elements.promptContent.style.transform = `scaleX(${x})`;
    applyResponsiveLayout();
    elements.mirrorBadge.textContent = localView.followRoomMirror ? "房间镜像已开启" : "本机镜像已开启";
    elements.mirrorBadge.classList.toggle("visible", !isInlineEditing && (horizontal || vertical));
    elements.followRoomMirror.checked = localView.followRoomMirror;
    elements.displayFollowMirror.setAttribute("aria-pressed", String(localView.followRoomMirror));
    [["mirrorHorizontal", "displayMirrorHorizontal", horizontal], ["mirrorVertical", "displayMirrorVertical", vertical]].forEach(([normalId, displayId, active]) => {
      $(normalId).setAttribute("aria-pressed", String(active));
      $(displayId).setAttribute("aria-pressed", String(active));
    });
    updateMirrorPermissions();
  }

  function updateMirrorPermissions() {
    const disabled = localView.followRoomMirror && (!hasPermission("editAppearance") || sync?.room?.liveLocked === true);
    $("mirrorHorizontal").disabled = disabled;
    $("mirrorVertical").disabled = disabled;
    elements.displayMirrorHorizontal.disabled = disabled;
    elements.displayMirrorVertical.disabled = disabled;
  }

  function setFollowRoomMirror(follow) {
    if (!follow && localView.followRoomMirror) {
      localView.mirrorHorizontal = state.mirrorHorizontal;
      localView.mirrorVertical = state.mirrorVertical;
    }
    localView.followRoomMirror = follow;
    saveLocalView();
    updateMirror();
  }

  function toggleMirror(key) {
    if (localView.followRoomMirror) {
      if (!hasPermission("editAppearance") || sync?.room?.liveLocked) return;
      state[key] = !state[key];
      saveState([key]);
    } else {
      localView[key] = !localView[key];
      saveLocalView();
    }
    updateMirror();
  }

  function toggleScrollDirection() {
    if (!hasPermission("editAppearance") || sync?.room?.liveLocked) return;
    const anchor = getLineAnchor();
    state.reverseScroll = !state.reverseScroll;
    applyState();
    elements.stage.scrollTop = scrollTopForAnchor(anchor);
    preciseScrollTop = elements.stage.scrollTop;
    remotePlaybackAnchor = null;
    lastFrameTime = 0;
    saveState(["reverseScroll"]);
    sync?.flushStatePatch?.();
    if (isPlaying && ownsPlaybackClock) sync?.sendPlayback("sync", getPlaybackSnapshot());
  }

  function readInlineText() {
    return elements.promptContent.innerText.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
  }

  function placeCaretAtPoint(x, y) {
    let range = null;
    if (document.caretPositionFromPoint) {
      const position = document.caretPositionFromPoint(x, y);
      if (position) {
        range = document.createRange();
        range.setStart(position.offsetNode, position.offset);
        range.collapse(true);
      }
    } else if (document.caretRangeFromPoint) {
      range = document.caretRangeFromPoint(x, y);
    }
    if (!range || !elements.promptContent.contains(range.startContainer)) return;
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function enterInlineEdit(point) {
    if (isInlineEditing || !state.script.trim() || !hasPermission("editScript")) return;
    const shouldBroadcastPause = isPlaying && ownsPlaybackClock;
    stopPlayback();
    if (shouldBroadcastPause) sync?.sendPlayback("pause", getPlaybackSnapshot());
    isInlineEditing = true;
    elements.promptContent.classList.remove("unified-layout");
    elements.promptContent.textContent = state.script;
    window.clearTimeout(aidTimer);
    elements.visualAid.classList.remove("visible");
    elements.promptContent.setAttribute("contenteditable", "plaintext-only");
    elements.promptContent.setAttribute("spellcheck", "true");
    elements.stageWrap.classList.add("editing");
    elements.inlineEditButton.innerHTML = "<span>✓</span> 完成编辑";
    elements.inlineEditButton.setAttribute("aria-pressed", "true");
    elements.inlineEditHint.textContent = "Esc 或 Ctrl + Enter 完成";
    updateMirror();
    requestAnimationFrame(() => {
      elements.promptContent.focus({ preventScroll: true });
      if (point) {
        placeCaretAtPoint(point.x, point.y);
      } else {
        const rect = elements.stage.getBoundingClientRect();
        placeCaretAtPoint(rect.left + rect.width / 2, rect.top + rect.height * state.guidePosition / 100);
      }
    });
  }

  function exitInlineEdit() {
    if (!isInlineEditing) return;
    state.script = readInlineText();
    isInlineEditing = false;
    elements.promptContent.removeAttribute("contenteditable");
    elements.promptContent.setAttribute("spellcheck", "false");
    elements.stageWrap.classList.remove("editing");
    elements.inlineEditButton.innerHTML = "<span>✎</span> 编辑文稿";
    elements.inlineEditButton.setAttribute("aria-pressed", "false");
    elements.inlineEditHint.textContent = "双击文字可原位修改";
    elements.scriptInput.value = state.script;
    renderScript();
    updateMirror();
    saveState(["script"]);
  }

  function stopPlayback() {
    isPlaying = false;
    lastFrameTime = 0;
    manualScrollActive = false;
    window.clearTimeout(manualScrollResumeTimer);
    if (animationFrame) cancelAnimationFrame(animationFrame);
    animationFrame = null;
    elements.playButton.classList.remove("playing");
    elements.playButton.setAttribute("aria-label", "开始自动滚动");
    elements.playTitle.textContent = "开始滚动";
    ownsPlaybackClock = false;
    remotePlaybackAnchor = null;
    remoteManualTarget = null;
    preciseScrollTop = null;
    updateWakeLock();
  }

  async function updateWakeLock() {
    const shouldLock = (isPlaying || Boolean(document.fullscreenElement)) && !document.hidden;
    const status = $("screenAwakeStatus");
    if (!shouldLock && wakeLock) {
      const current = wakeLock;
      wakeLock = null;
      try { await current.release(); } catch {}
      status.textContent = "";
      return;
    }
    if (!shouldLock) { status.textContent = ""; return; }
    if (wakeLock) return;
    if (!navigator.wakeLock?.request) {
      status.textContent = "屏幕常亮不可用，请关闭系统自动锁屏";
      return;
    }
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      status.textContent = "屏幕常亮已开启";
      wakeLock.addEventListener("release", () => { wakeLock = null; status.textContent = "屏幕常亮已释放"; });
    } catch { status.textContent = "屏幕常亮失败，请关闭系统自动锁屏"; }
  }

  function tick(timestamp) {
    if (!isPlaying && !remoteManualTarget) {
      animationFrame = null;
      return;
    }
    if (manualScrollActive) {
      preciseScrollTop = elements.stage.scrollTop;
      lastFrameTime = timestamp;
      animationFrame = requestAnimationFrame(tick);
      return;
    }
    if (!lastFrameTime) lastFrameTime = timestamp;
    const deltaSeconds = Math.min((timestamp - lastFrameTime) / 1000, 0.05);
    lastFrameTime = timestamp;
    const previous = elements.stage.scrollTop;
    if (preciseScrollTop !== null && Math.abs(previous - preciseScrollTop) > 2) {
      preciseScrollTop = previous;
    }
    if (remoteManualTarget) {
      if (preciseScrollTop === null) preciseScrollTop = previous;
      const drift = remoteManualTarget.position - preciseScrollTop;
      const followAmount = 1 - Math.exp(-10 * deltaSeconds);
      preciseScrollTop += drift * followAmount;
      if (Math.abs(drift) < 0.75) preciseScrollTop = remoteManualTarget.position;
      lastRemoteScrollWriteAt = performance.now();
      elements.stage.scrollTop = preciseScrollTop;
      const targetAge = performance.now() - remoteManualTarget.receivedAt;
      if (Math.abs(remoteManualTarget.position - preciseScrollTop) < 0.75 && targetAge > 120) {
        const completedTarget = remoteManualTarget;
        remoteManualTarget = null;
        if (completedTarget.playing) {
          remotePlaybackAnchor = {
            position: preciseScrollTop,
            speed: scrollVelocity(),
            receivedAt: performance.now(),
            playing: true
          };
        } else {
          lastFrameTime = 0;
          animationFrame = null;
          return;
        }
      }
      animationFrame = requestAnimationFrame(tick);
      return;
    }
    const baseSpeed = localScrollSpeed();
    const baseVelocity = scrollVelocity();
    const direction = state.reverseScroll ? -1 : 1;
    let effectiveVelocity = baseVelocity;
    if (!ownsPlaybackClock && remotePlaybackAnchor?.playing) {
      const elapsedSeconds = Math.max(0, (performance.now() - remotePlaybackAnchor.receivedAt) / 1000);
      const expectedPosition = remotePlaybackAnchor.position + remotePlaybackAnchor.speed * elapsedSeconds;
      const drift = expectedPosition - elements.stage.scrollTop;
      const correctionLimit = Math.max(baseSpeed * 0.15, baseSpeed * 0.25);
      const correction = Math.abs(drift) < 4 ? 0 : Math.max(-correctionLimit, Math.min(correctionLimit, drift * 0.35));
      effectiveVelocity = baseVelocity + correction;
      if (direction * effectiveVelocity < baseSpeed * 0.7) effectiveVelocity = direction * baseSpeed * 0.7;
    }
    if (preciseScrollTop === null) preciseScrollTop = elements.stage.scrollTop;
    preciseScrollTop += effectiveVelocity * deltaSeconds;
    elements.stage.scrollTop = preciseScrollTop;
    const reachedEnd = state.reverseScroll
      ? elements.stage.scrollTop <= 1
      : elements.stage.scrollTop >= elements.stage.scrollHeight - elements.stage.clientHeight - 1;
    if (reachedEnd && elements.stage.scrollTop === previous) {
      const shouldBroadcastPause = ownsPlaybackClock;
      stopPlayback();
      elements.playTitle.textContent = "已到结尾";
      if (!applyingRemotePlayback && shouldBroadcastPause) sync?.sendPlayback("pause", getPlaybackSnapshot());
      return;
    }
    if (!applyingRemotePlayback && ownsPlaybackClock && sync?.permissions?.controlProgress && timestamp - lastProgressBroadcast >= 400) {
      lastProgressBroadcast = timestamp;
      sync.sendPlayback("sync", getPlaybackSnapshot());
    }
    animationFrame = requestAnimationFrame(tick);
  }

  function beginManualScroll() {
    if (!hasPermission("controlProgress")) return;
    window.clearTimeout(manualScrollResumeTimer);
    manualScrollActive = true;
    manualScrollChanged = false;
    preciseScrollTop = elements.stage.scrollTop;
    if (isPlaying) ownsPlaybackClock = true;
    remotePlaybackAnchor = null;
    remoteManualTarget = null;
  }

  function finishManualScroll(delay = 100) {
    if (!manualScrollActive) return;
    window.clearTimeout(manualScrollResumeTimer);
    manualScrollResumeTimer = window.setTimeout(() => {
      manualScrollActive = false;
      preciseScrollTop = elements.stage.scrollTop;
      lastFrameTime = 0;
      window.clearTimeout(manualProgressTimer);
      if (manualScrollChanged && sync?.permissions?.controlProgress) {
        sync.sendPlayback("scrub", getPlaybackSnapshot());
        lastProgressBroadcast = performance.now();
        lastManualProgressBroadcast = lastProgressBroadcast;
      }
      manualScrollChanged = false;
    }, delay);
  }

  function broadcastManualProgress() {
    if (!sync?.permissions?.controlProgress) return;
    const now = performance.now();
    const remaining = 50 - (now - lastManualProgressBroadcast);
    window.clearTimeout(manualProgressTimer);
    if (remaining <= 0) {
      sync.sendPlayback("scrub", getPlaybackSnapshot());
      lastManualProgressBroadcast = now;
      return;
    }
    manualProgressTimer = window.setTimeout(() => {
      sync.sendPlayback("scrub", getPlaybackSnapshot());
      lastManualProgressBroadcast = performance.now();
    }, remaining);
  }

  function defaultGamepadBindings() {
    return Object.fromEntries(REMOTE_ACTIONS.map(({ id, defaults = [] }) => [id, [...defaults]]));
  }

  function loadGamepadBindings() {
    const defaults = defaultGamepadBindings();
    try {
      const saved = JSON.parse(localStorage.getItem(GAMEPAD_BINDINGS_KEY));
      const bindings = Array.isArray(saved) && saved.length === 4
        ? { ...defaults, scrollUp: saved.slice(0, 2), scrollDown: saved.slice(2) }
        : Object.fromEntries(REMOTE_ACTIONS.map(({ id }) => [id, saved?.[id] ?? defaults[id]]));
      const groups = Object.values(bindings);
      if (groups.every(Array.isArray)) {
        const buttons = groups.flat();
        if (buttons.every((button) => Number.isSafeInteger(button) && button >= 0)
          && new Set(buttons).size === buttons.length) return bindings;
      }
    } catch {}
    return defaults;
  }

  function bindRemoteControls() {
    const dialog = $("gamepadDialog");
    const type = $("remoteDeviceType");
    const list = $("gamepadBindings");
    const status = $("gamepadStatus");
    const connect = $("connectTouchRemoteButton");
    const hid = navigator.hid;
    const canUseGamepad = typeof navigator.getGamepads === "function";
    const gestureLabels = {
      tap: "轻点", swipeUp: "上滑", swipeDown: "下滑", swipeLeft: "左滑", swipeRight: "右滑"
    };

    function defaultTouchBindings() {
      const bindings = Object.fromEntries(REMOTE_ACTIONS.map(({ id }) => [id, []]));
      bindings.togglePlayback.push("tap");
      bindings.scrollUp.push("swipeDown");
      bindings.scrollDown.push("swipeUp");
      return bindings;
    }

    let gamepadBindings = loadGamepadBindings();
    let touchBindings = defaultTouchBindings();
    const savedTouch = localView.touchRemoteBindings;
    if (savedTouch && typeof savedTouch === "object") {
      touchBindings = Object.fromEntries(REMOTE_ACTIONS.map(({ id }) => [id, []]));
      for (const gesture of Object.keys(gestureLabels)) {
        const actionId = savedTouch[gesture];
        if (Object.hasOwn(touchBindings, actionId)) touchBindings[actionId].push(gesture);
      }
    }

    type.value = localView.remoteType === "touch" ? "touch" : "gamepad";
    const isTouch = () => type.value === "touch";
    const activeBindings = () => isTouch() ? touchBindings : gamepadBindings;
    let capture = null;
    let notice = "";
    let gamepad = null;
    let pressed = [];
    let waitForRelease = false;
    let frame = null;
    let previousTime = null;
    let remainder = 0;
    let touchDevice = null;
    let touchReader = null;
    let touchScroll = null;
    let busy = false;
    let connectionAttempt = 0;
    let touchError = "";

    function buttonLabel(button) {
      if (isTouch()) return gestureLabels[button];
      const standard = !gamepad || gamepad.mapping === "standard";
      return (standard && GAMEPAD_BUTTON_LABELS[button]) || `按钮 ${button + 1}`;
    }

    function renderStatus() {
      const message = !window.isSecureContext ? "请通过 HTTPS 或本机 localhost 打开页面。"
        : capture && !busy ? `${capture.action.label}：请按下要绑定的按键。`
        : isTouch()
          ? !hid ? "此浏览器不支持连接触摸遥控器。请使用桌面 Chrome 或 Edge。"
            : busy ? "正在处理遥控器连接…"
            : touchError || notice || (touchDevice
              ? `${touchDevice.productName || "触摸遥控器"} 已连接。`
              : "在系统中配对遥控器，然后在此连接。")
          : !canUseGamepad ? "当前浏览器无法读取手柄。"
            : notice || (gamepad ? "手柄已连接。" : "连接手柄后，按任意键激活。");
      if (status.textContent !== message) status.textContent = message;
    }

    function updateCapture() {
      list.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
      capture?.control.setAttribute("aria-pressed", "true");
      renderStatus();
    }

    function renderBindings(focusId = document.activeElement?.id) {
      const bindings = activeBindings();
      const canCapture = window.isSecureContext && (isTouch() ? hid && !busy : canUseGamepad);
      connect.classList.toggle("hidden", !isTouch());
      connect.disabled = !window.isSecureContext || !hid || busy || Boolean(touchDevice);
      const captureId = capture?.control.id;
      const template = $("gamepadActionTemplate");
      const rows = REMOTE_ACTIONS.map((action) => {
        const row = template.content.firstElementChild.cloneNode(true);
        const title = row.querySelector(".gamepad-action-label");
        const controls = row.querySelector(".gamepad-action-controls");
        title.id = `remote-${action.id}-label`;
        title.textContent = action.label;
        row.setAttribute("aria-labelledby", title.id);

        function captureButton(control, button, label) {
          control.id = `remote-${action.id}-${button ?? "add"}`;
          control.setAttribute("aria-label", label);
          control.setAttribute("aria-pressed", "false");
          control.disabled = !canCapture;
          control.addEventListener("click", () => {
            touchReader?.cancel();
            capture = capture?.control === control ? null : { action, button, control };
            notice = "";
            updateCapture();
            if (capture && isTouch() && !touchDevice) connectTouchRemote();
          });
        }

        const add = controls.querySelector("button");
        captureButton(add, null, `添加按键：${action.label}`);
        for (const button of bindings[action.id]) {
          const label = buttonLabel(button);
          const pair = $("gamepadButtonTemplate").content.firstElementChild.cloneNode(true);
          const [rebind, remove] = pair.querySelectorAll("button");
          rebind.textContent = label;
          captureButton(rebind, button, `更换 ${label}：${action.label}`);
          remove.id = `${rebind.id}-remove`;
          remove.setAttribute("aria-label", `移除 ${label}：${action.label}`);
          remove.addEventListener("click", () => {
            bindings[action.id] = bindings[action.id].filter((other) => other !== button);
            saveBindings(add.id);
          });
          controls.insertBefore(pair, add);
        }
        return row;
      });
      list.replaceChildren(...rows);
      if (capture) {
        capture.control = $(captureId);
        capture.control.setAttribute("aria-pressed", "true");
      }
      if (focusId && list.contains($(focusId))) $(focusId).focus();
      renderStatus();
    }

    function saveBindings(focusId) {
      capture = null;
      notice = "已保存到当前浏览器。";
      try {
        if (isTouch()) {
          localView.touchRemoteBindings = Object.fromEntries(Object.entries(touchBindings)
            .flatMap(([action, buttons]) => buttons.map(button => [button, action])));
          localStorage.setItem(LOCAL_VIEW_KEY, JSON.stringify(localView));
        } else {
          localStorage.setItem(GAMEPAD_BINDINGS_KEY, JSON.stringify(gamepadBindings));
        }
      } catch {
        notice = "当前会话已应用，浏览器未能保存设置。";
      }
      renderBindings(focusId);
    }

    function acceptButton(button) {
      const { action, button: previous } = capture;
      const bindings = activeBindings();
      for (const id of Object.keys(bindings)) {
        bindings[id] = bindings[id].filter((other) => other !== button || id === action.id);
      }
      const assigned = bindings[action.id];
      if (previous !== null && previous !== button) assigned.splice(assigned.indexOf(previous), 1);
      if (!assigned.includes(button)) assigned.push(button);
      saveBindings(`remote-${action.id}-${button}`);
    }

    function scrollStage(distance) {
      elements.stage.scrollTop += isVerticallyMirrored() ? -distance : distance;
    }

    function stopTouchScrolling() {
      if (!touchScroll) return;
      cancelAnimationFrame(touchScroll.frame);
      touchScroll = null;
      finishManualScroll();
    }

    function scrollTouchStep(direction) {
      if (!hasPermission("controlProgress") || !state.script.trim()) return;
      const { lineHeight } = getLayoutMetrics();
      const stage = elements.stage;
      const from = stage.scrollTop;
      const distance = direction * lineHeight * (isVerticallyMirrored() ? -1 : 1);
      const target = Math.max(0, Math.min(stage.scrollHeight - stage.clientHeight, (touchScroll?.target ?? from) + distance));
      if (touchScroll) cancelAnimationFrame(touchScroll.frame);
      else beginManualScroll();
      const started = performance.now();

      function move(now) {
        const fraction = Math.max(0, Math.min(1, (now - started) / 200));
        stage.scrollTop = from + (target - from) * (1 - (1 - fraction) ** 2);
        if (fraction < 1) {
          touchScroll.frame = requestAnimationFrame(move);
        } else {
          touchScroll = null;
          finishManualScroll();
        }
      }

      touchScroll = { target, frame: requestAnimationFrame(move) };
    }

    function receiveTouchReport(event) {
      if (!isTouch()) return;
      const enabled = !document.hidden && document.hasFocus()
        && !isInlineEditing && (dialog.open || !document.querySelector("dialog[open]"));
      const gesture = touchReader?.read(event, enabled);
      if (!gesture) return;
      if (dialog.open) {
        if (capture) acceptButton(gesture);
        else {
          notice = `检测到${buttonLabel(gesture)}。`;
          renderStatus();
        }
        return;
      }

      const action = REMOTE_ACTIONS.find(({ id }) => touchBindings[id].includes(gesture));
      if (!action) return;
      if (action.run) {
        action.run();
      } else {
        scrollTouchStep(action.id === "scrollUp" ? -1 : 1);
      }
    }

    async function connectTouchRemote() {
      if (!isTouch() || !hid || busy || touchDevice) return;
      const attempt = connectionAttempt;
      notice = "";
      touchError = "";
      busy = true;
      renderBindings();
      try {
        const [device] = await hid.requestDevice({ filters: [touchscreenUsage] });
        if (!device || attempt !== connectionAttempt) return;
        const reader = createTouchRemoteReader(device.collections);
        if (!reader) {
          touchError = "此设备未提供可识别的单指触摸输入。";
          return;
        }
        await device.open();
        if (attempt !== connectionAttempt) {
          await device.close();
          return;
        }
        touchDevice = device;
        touchReader = reader;
        device.addEventListener("inputreport", receiveTouchReport);
      } catch (error) {
        touchError = error.name === "NotAllowedError"
          ? "浏览器无法打开此设备。请用独立的桌面 Chrome 或 Edge 重试，并检查系统的输入设备权限。"
          : "连接遥控器失败。请确认设备仍已配对，再试一次。";
      } finally {
        busy = false;
        if (!touchDevice && attempt === connectionAttempt) capture = null;
        renderBindings(capture?.control.id);
      }
    }

    connect.addEventListener("click", connectTouchRemote);

    function clearTouchDevice() {
      const device = touchDevice;
      device?.removeEventListener("inputreport", receiveTouchReport);
      touchDevice = null;
      touchReader = null;
      stopTouchScrolling();
      return device;
    }

    hid?.addEventListener("disconnect", ({ device }) => {
      if (device !== touchDevice) return;
      clearTouchDevice();
      capture = null;
      touchError = "遥控器已断开。请重新连接。";
      renderBindings();
    });

    function stopScrolling() {
      if (previousTime === null) return;
      previousTime = null;
      remainder = 0;
      finishManualScroll(0);
    }

    function sample(timestamp) {
      frame = null;
      if (isTouch() || document.hidden || !document.hasFocus()) {
        stopScrolling();
        return;
      }
      const pads = Array.from(navigator.getGamepads());
      const previousPad = gamepad;
      gamepad = pads.find((pad) => pad?.connected && pad.index === previousPad?.index && pad.id === previousPad.id)
        ?? pads.find((pad) => pad?.connected);
      if (gamepad) schedule();
      const switched = gamepad?.index !== previousPad?.index || gamepad?.id !== previousPad?.id;
      const lastPressed = switched ? [] : pressed;
      pressed = Array.from(gamepad?.buttons ?? [], (button) => button.pressed);

      if (dialog.open) {
        const button = pressed.findIndex((isPressed, index) => isPressed && !lastPressed[index]);
        if (capture && button >= 0) acceptButton(button);
        else if (switched && !capture) renderBindings();
        waitForRelease = pressed.some(Boolean);
        renderStatus();
        stopScrolling();
        return;
      }
      if (isInlineEditing || document.querySelector("dialog[open]") || (switched && previousPad)) {
        waitForRelease = pressed.some(Boolean);
        stopScrolling();
        return;
      }
      if (waitForRelease && pressed.some(Boolean)) return;
      waitForRelease = false;
      for (const { id, run } of REMOTE_ACTIONS) {
        if (run && gamepadBindings[id].some((button) => pressed[button] && !lastPressed[button])) run();
      }
      const up = gamepadBindings.scrollUp.some((button) => pressed[button]);
      const down = gamepadBindings.scrollDown.some((button) => pressed[button]);
      const direction = Number(down) - Number(up);
      if (!direction || !hasPermission("controlProgress") || !state.script.trim()) {
        stopScrolling();
        return;
      }

      if (previousTime === null || !manualScrollActive) beginManualScroll();
      const distance = previousTime === null ? 1 : localScrollSpeed() * Math.min((timestamp - previousTime) / 1000, 0.05);
      previousTime = timestamp;
      // 累积亚像素位移，避免高刷新率下每帧位移被取整为零。
      remainder += direction * distance;
      const pixels = Math.trunc(remainder);
      remainder -= pixels;
      if (pixels) scrollStage(pixels);
      finishManualScroll();
    }

    function schedule() {
      if (window.isSecureContext && canUseGamepad && !isTouch() && frame === null) {
        frame = requestAnimationFrame(sample);
      }
    }

    function suspendControls() {
      waitForRelease = true;
      touchReader?.cancel();
      stopTouchScrolling();
      stopScrolling();
    }

    type.addEventListener("change", async () => {
      localView.remoteType = type.value;
      saveLocalView();
      capture = null;
      notice = "";
      touchError = "";
      suspendControls();
      if (isTouch()) {
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
      } else {
        connectionAttempt++;
        schedule();
      }
      const device = !isTouch() && clearTouchDevice();
      if (device) busy = true;
      renderBindings();
      if (!device) return;
      try {
        await device.close();
      } catch {
        touchError = "关闭设备连接失败。";
      } finally {
        busy = false;
        renderBindings();
      }
    });

    $("gamepadSettingsButton").addEventListener("click", () => {
      closeAppearancePopover();
      elements.appearanceButton.focus();
      notice = "";
      touchReader?.cancel();
      stopTouchScrolling();
      renderBindings();
      dialog.showModal();
      schedule();
    });
    $("closeGamepadButton").addEventListener("click", () => dialog.close());
    dialog.addEventListener("cancel", (event) => {
      if (!capture) return;
      event.preventDefault();
      capture = null;
      touchReader?.cancel();
      updateCapture();
    });
    dialog.addEventListener("close", () => {
      capture = null;
      touchReader?.cancel();
    });
    $("resetGamepadButton").addEventListener("click", () => {
      if (isTouch()) touchBindings = defaultTouchBindings();
      else gamepadBindings = defaultGamepadBindings();
      saveBindings();
    });

    elements.stage.addEventListener("pointerdown", stopTouchScrolling, { passive: true });
    elements.stage.addEventListener("wheel", stopTouchScrolling, { passive: true });
    window.addEventListener("gamepadconnected", schedule);
    window.addEventListener("focus", schedule);
    window.addEventListener("blur", suspendControls);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) suspendControls();
      else schedule();
    });
    schedule();
  }

  function closeMobileTransportMenu() {
    $("mobileTransportMenu").classList.add("hidden");
    $("mobileMoreButton").setAttribute("aria-expanded", "false");
  }

  function togglePlayback() {
    if (!hasPermission("controlPlayback")) return;
    if (isInlineEditing) exitInlineEdit();
    if (isPlaying) {
      stopPlayback();
      sync?.sendPlayback("pause", getPlaybackSnapshot());
      return;
    }
    if (!state.script.trim()) return;
    if (getProgress() >= 1 - 2 / Math.max(2, elements.stage.scrollHeight - elements.stage.clientHeight)) {
      elements.stage.scrollTop = startScrollTop();
    }
    preciseScrollTop = elements.stage.scrollTop;
    isPlaying = true;
    ownsPlaybackClock = true;
    elements.playButton.classList.add("playing");
    elements.playButton.setAttribute("aria-label", "暂停自动滚动");
    elements.playTitle.textContent = "正在滚动";
    animationFrame = requestAnimationFrame(tick);
    updateWakeLock();
    sync?.sendPlayback("play", getPlaybackSnapshot());
  }

  function changeSpeed(delta) {
    if (!hasPermission("controlPlayback")) return;
    state.scrollSpeed = Math.min(180, Math.max(5, state.scrollSpeed + delta));
    $("scrollSpeed").value = state.scrollSpeed;
    setRangeProgress($("scrollSpeed"));
    updateOutputs();
    showVisualAid("scrollSpeed");
    saveState(["scrollSpeed"]);
  }

  function getAidCopy(id) {
    const value = state[id];
    const copy = {
      fontSize: {
        title: "字号",
        value: `${value} px`,
        tip: value < 42 ? "字号偏小，远离屏幕时可能吃力。" : value > 92 ? "适合远距离阅读，注意每行字数会减少。" : "适合桌面和中近距离提词。"
      },
      lineHeight: {
        title: "行间距",
        value: `${Number(value).toFixed(2).replace(/0$/, "")} · ${Math.round(state.fontSize * value)} px/行`,
        tip: value < 1.3 ? "行距较密，建议提高到 1.35 以上。" : value > 1.9 ? "行距较松，视线移动距离会更长。" : "当前行距舒展，适合连续阅读。"
      },
      marginLeft: {
        title: "左边距",
        value: `${value}%`,
        tip: value < 55 ? "内容较窄，适合短句和近距离阅读。" : value > 85 ? "单行可能过长，视线横向移动会增加。" : "宽度适中，视线容易回到下一行。"
      },
      guidePosition: {
        title: "阅读定位线",
        value: `${value}%`,
        tip: value < 35 ? "位置偏上，适合镜头位于屏幕上方。" : value > 58 ? "位置偏下，可能让视线远离镜头。" : "位于常用阅读区，容易保持视线稳定。"
      },
      scrollSpeed: {
        title: "自动滚动速度",
        value: `${value}`,
        tip: value < 30 ? "慢速，适合停顿较多的讲解。" : value > 100 ? "速度较快，建议先试读确认节奏。" : "适合正常语速，可边读边微调。"
      }
    };
    if (id === "marginRight") return { title: "右边距", value: `${value}%`, tip: "文字距离提词区域右边缘的留白。" };
    if (id === "marginLeft") return { title: "左边距", value: `${value}%`, tip: "文字距离提词区域左边缘的留白。" };
    return copy[id];
  }

  function hideVisualAid(delay = 900) {
    window.clearTimeout(aidTimer);
    aidTimer = window.setTimeout(() => {
      elements.visualAid.classList.remove("visible");
    }, delay);
  }

  function showVisualAid(id, keepVisible = false) {
    const copy = getAidCopy(id);
    if (!copy || state.focusMode) return;
    window.clearTimeout(aidTimer);

    if (id === "lineHeight" || id === "fontSize" || id === "letterSpacing") {
      elements.visualAid.hidden = true;
      elements.visualAid.classList.remove("visible");
      elements.visualAid.removeAttribute("data-aid");
      return;
    }

    elements.visualAid.hidden = false;
    elements.visualAid.dataset.aid = id;
    elements.aidTitle.textContent = copy.title;
    elements.aidValue.textContent = copy.value;
    elements.aidTip.textContent = copy.tip;
    elements.visualAid.classList.add("visible");
    if (!keepVisible) hideVisualAid(1100);
  }

  function toggleFocus() {
    closeAppearancePopover();
    if (elements.editorDialog.open) elements.editorDialog.close();
    state.focusMode = !state.focusMode;
    elements.appShell.classList.toggle("focus-mode", state.focusMode);
    updateImmersiveControls();
  }

  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function updateImmersiveControls() {
    const fullscreen = Boolean(fullscreenElement());
    const active = fullscreen || state.focusMode;
    elements.exitImmersiveLabel.textContent = fullscreen ? "退出全屏" : "退出专注";
    elements.exitImmersiveButton.setAttribute("aria-label", fullscreen ? "退出全屏" : "退出专注模式");
    elements.exitImmersiveButton.setAttribute("aria-hidden", String(!active));
    elements.exitImmersiveButton.tabIndex = active ? 0 : -1;
  }

  async function exitImmersiveMode() {
    const exitFullscreen = document.exitFullscreen || document.webkitExitFullscreen;
    if (fullscreenElement() && exitFullscreen) {
      try { await exitFullscreen.call(document); } catch { /* 仍继续退出专注模式 */ }
    }
    if (state.focusMode) toggleFocus();
    focusEnabledForFullscreen = false;
  }

  function setMarginPopover(open) {
    $("marginPopover").hidden = !open;
    $("marginPopover").classList.toggle("open", open);
    $("marginButton").setAttribute("aria-expanded", String(open));
  }

  function readingOffset() {
    const lines = unifiedLines(state.script);
    const anchor = Math.max(0, Math.min(lines.length - 1, getLineAnchor()));
    return lines.slice(0, Math.floor(anchor)).reduce((sum, line) => sum + Math.max(1, line.length), 0) + (anchor % 1) * Math.max(1, lines[Math.floor(anchor)].length);
  }

  function restoreReadingOffset(offset) {
    const lines = unifiedLines(state.script);
    let index = 0;
    while (index < lines.length - 1 && offset >= Math.max(1, lines[index].length)) offset -= Math.max(1, lines[index++].length);
    const anchor = index + Math.min(1, offset / Math.max(1, lines[index].length));
    elements.stage.scrollTop = scrollTopForAnchor(anchor);
    preciseScrollTop = elements.stage.scrollTop;
    remotePlaybackAnchor = null;
    lastFrameTime = 0;
  }

  function changeMargins(patch) {
    if (!hasPermission("editAppearance")) return;
    const offset = readingOffset();
    Object.assign(state, normalizeMargins(state, patch));
    applyState();
    restoreReadingOffset(offset);
    saveState(["marginLeft", "marginRight", "marginsLinked", "contentWidth"]);
    sync?.flushStatePatch?.();
    if (isPlaying && ownsPlaybackClock) sync?.sendPlayback("sync", getPlaybackSnapshot());
  }

  function setAppearancePopover(open) {
    elements.appearancePopover.classList.toggle("open", open);
    elements.appearancePopover.setAttribute("aria-hidden", String(!open));
    elements.appearanceButton.setAttribute("aria-expanded", String(open));
  }

  function closeAppearancePopover() {
    setAppearancePopover(false);
    setMarginPopover(false);
  }

  function backToTop() {
    if (!hasPermission("controlProgress")) return;
    stopPlayback();
    elements.stage.scrollTo({ top: startScrollTop(), behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    sync?.sendPlayback("top", { ...getPlaybackSnapshot(), playing: false, progress: 0 });
  }

  function hasPermission(permission) {
    return !sync?.room || Boolean(sync.permissions?.[permission]);
  }

  function getProgress() {
    const maximum = elements.stage.scrollHeight - elements.stage.clientHeight;
    if (maximum <= 0) return 0;
    if (state.reverseScroll) {
      const start = startScrollTop();
      return start > 0 ? Math.min(1, Math.max(0, (start - elements.stage.scrollTop) / start)) : 0;
    }
    return Math.min(1, Math.max(0, elements.stage.scrollTop / maximum));
  }

  function startScrollTop() {
    return state.reverseScroll ? scrollTopForAnchor(0) : 0;
  }

  function getLayoutMetrics() {
    const style = getComputedStyle(elements.promptContent);
    const lineHeight = Number.parseFloat(style.lineHeight) || state.fontSize * state.lineHeight;
    const textOrigin = elements.promptContent.offsetTop + (Number.parseFloat(style.paddingTop) || 0);
    const guidePosition = isVerticallyMirrored() ? 100 - state.guidePosition : state.guidePosition;
    const guideY = elements.stage.clientHeight * guidePosition / 100;
    return { lineHeight, textOrigin, guideY };
  }

  function getLineAnchor() {
    const { lineHeight, textOrigin, guideY } = getLayoutMetrics();
    const physicalAnchor = lineHeight > 0 ? (elements.stage.scrollTop + guideY - textOrigin) / lineHeight : 0;
    return state.reverseScroll ? unifiedLines(state.script).length - 1 - physicalAnchor : physicalAnchor;
  }

  function scrollTopForAnchor(anchor) {
    const { lineHeight, textOrigin, guideY } = getLayoutMetrics();
    const maximum = Math.max(0, elements.stage.scrollHeight - elements.stage.clientHeight);
    const physicalAnchor = state.reverseScroll ? unifiedLines(state.script).length - 1 - anchor : anchor;
    return Math.min(maximum, Math.max(0, textOrigin + physicalAnchor * lineHeight - guideY));
  }

  function localScrollSpeed() {
    return state.scrollSpeed * elements.stage.clientWidth / REFERENCE_STAGE_WIDTH;
  }

  function scrollVelocity() {
    return localScrollSpeed() * (state.reverseScroll ? -1 : 1);
  }

  function getPlaybackSnapshot() {
    return {
      playing: isPlaying,
      progress: getProgress(),
      anchor: getLineAnchor(),
      speed: state.scrollSpeed,
      extent: Math.max(0, elements.stage.scrollHeight - elements.stage.clientHeight)
    };
  }

  function applyRemotePlayback(playback) {
    if (!playback) return;
    applyingRemotePlayback = true;
    ownsPlaybackClock = Boolean(playback.playing && playback.sourceDeviceId && playback.sourceDeviceId === sync?.session?.deviceId);
    if (Number.isFinite(Number(playback.speed))) {
      state.scrollSpeed = Number(playback.speed);
      $("scrollSpeed").value = state.scrollSpeed;
      setRangeProgress($("scrollSpeed"));
      updateOutputs();
    }
    requestAnimationFrame(() => {
      const maximum = elements.stage.scrollHeight - elements.stage.clientHeight;
      const target = Number.isFinite(Number(playback.anchor))
        ? scrollTopForAnchor(Number(playback.anchor))
        : Math.max(0, state.reverseScroll
          ? startScrollTop() * (1 - Math.min(1, Math.max(0, Number(playback.progress) || 0)))
          : maximum * Math.min(1, Math.max(0, Number(playback.progress) || 0)));
      const action = playback.action || "snapshot";
      const drift = target - elements.stage.scrollTop;
      if (action === "scrub") {
        if (!playback.playing && isPlaying) stopPlayback();
        remoteManualTarget = {
          position: target,
          receivedAt: performance.now(),
          playing: Boolean(playback.playing)
        };
        remotePlaybackAnchor = null;
        preciseScrollTop = elements.stage.scrollTop;
        if (playback.playing && !isPlaying && state.script.trim()) {
          isPlaying = true;
          elements.playButton.classList.add("playing");
          elements.playButton.setAttribute("aria-label", "暂停自动滚动");
          elements.playTitle.textContent = "正在滚动";
        }
        if (!animationFrame) animationFrame = requestAnimationFrame(tick);
        applyingRemotePlayback = false;
        return;
      }
      const requiresExactPosition = !playback.playing || action === "play" || action === "pause" || action === "seek" || action === "top" || action === "snapshot";
      if (requiresExactPosition) {
        elements.stage.scrollTop = target;
        preciseScrollTop = target;
      } else if (preciseScrollTop === null) {
        preciseScrollTop = elements.stage.scrollTop;
      }
      remotePlaybackAnchor = playback.playing && !ownsPlaybackClock ? {
        position: target,
        speed: scrollVelocity(),
        receivedAt: performance.now(),
        playing: true
      } : null;
      if (playback.playing && !isPlaying && state.script.trim()) {
        isPlaying = true;
        elements.playButton.classList.add("playing");
        elements.playButton.setAttribute("aria-label", "暂停自动滚动");
        elements.playTitle.textContent = "正在滚动";
        animationFrame = requestAnimationFrame(tick);
      } else if (!playback.playing && isPlaying) stopPlayback();
      applyingRemotePlayback = false;
    });
  }

  function bindEvents() {
    elements.editorToggle.addEventListener("click", () => {
      if (isInlineEditing) exitInlineEdit();
      closeAppearancePopover();
      elements.scriptInput.value = state.script;
      elements.editorDialog.showModal();
      requestAnimationFrame(() => elements.scriptInput.focus({ preventScroll: true }));
    });
    $("draftHistorySelect").addEventListener("change", (event) => {
      $("restoreDraftButton").disabled = !event.target.value || !hasPermission("editScript");
    });
    $("restoreDraftButton").addEventListener("click", () => {
      const draft = draftHistory.find((item) => item.id === $("draftHistorySelect").value);
      if (!draft || !hasPermission("editScript")) return;
      if (!window.confirm("用选中的本机备份替换当前文稿吗？")) return;
      backupDraft("恢复前备份");
      state.script = draft.script;
      applyState();
      saveState(["script"]);
    });
    $("exportScriptButton").addEventListener("click", () => {
      const blob = new Blob([state.script], { type: "text/plain;charset=utf-8" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `CueWeave-文稿-${new Date().toISOString().slice(0, 10)}.txt`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
    });
    $("importScriptButton").addEventListener("click", () => {
      if (hasPermission("editScript")) $("scriptFileInput").click();
    });
    $("scriptFileInput").addEventListener("change", async (event) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file || !hasPermission("editScript")) return;
      try {
        const imported = (await file.text()).slice(0, 100_000);
        backupDraft("导入前备份");
        state.script = imported;
        applyState();
        saveState(["script"]);
      } catch { window.alert("文稿导入失败，请确认文件为普通文本格式。"); }
    });
    elements.closeEditorButton.addEventListener("click", () => elements.editorDialog.close());
    elements.editorDialog.addEventListener("click", (event) => {
      if (event.target === elements.editorDialog) elements.editorDialog.close();
    });
    elements.appearanceButton.addEventListener("click", (event) => {
      event.stopPropagation();
      setMarginPopover(false);
      setAppearancePopover(elements.appearanceButton.getAttribute("aria-expanded") !== "true");
    });
    $("marginButton").addEventListener("click", (event) => {
      event.stopPropagation();
      const open = $("marginPopover").hidden;
      closeAppearancePopover();
      setMarginPopover(open);
    });
    $("marginPopover").addEventListener("click", (event) => event.stopPropagation());
    $("marginsLinked").addEventListener("change", (event) => {
      const linked = event.target.checked;
      const average = Math.round((state.marginLeft + state.marginRight) / 2);
      changeMargins(linked ? { marginsLinked: true, marginLeft: average, marginRight: average } : { marginsLinked: false });
    });
    $("resetMargins").addEventListener("click", () => changeMargins({ marginLeft: 12, marginRight: 12, marginsLinked: true }));
    elements.appearancePopover.addEventListener("click", (event) => event.stopPropagation());
    document.addEventListener("click", closeAppearancePopover);
    elements.inlineEditButton.addEventListener("click", () => {
      if (isInlineEditing) exitInlineEdit();
      else enterInlineEdit();
    });
    elements.promptContent.addEventListener("dblclick", (event) => {
      if (!isInlineEditing) {
        event.preventDefault();
        enterInlineEdit({ x: event.clientX, y: event.clientY });
      }
    });
    elements.promptContent.addEventListener("input", () => {
      if (!isInlineEditing) return;
      state.script = readInlineText();
      elements.scriptInput.value = state.script;
      updateScriptMeta();
      saveState(["script"]);
    });
    elements.promptContent.addEventListener("keydown", (event) => {
      if (event.key === "Escape" || ((event.ctrlKey || event.metaKey) && event.key === "Enter")) {
        event.preventDefault();
        event.stopPropagation();
        exitInlineEdit();
        elements.stage.focus({ preventScroll: true });
      }
    });
    elements.scriptInput.addEventListener("focus", () => { if (isInlineEditing) exitInlineEdit(); });
    elements.scriptInput.addEventListener("input", (event) => {
      state.script = event.target.value;
      updateScriptMeta();
      scheduleScriptRender();
      saveState(["script"]);
    });
    $("mobileMoreButton").addEventListener("click", (event) => {
      event.stopPropagation();
      const menu = $("mobileTransportMenu");
      const open = menu.classList.toggle("hidden") === false;
      $("mobileMoreButton").setAttribute("aria-expanded", String(open));
    });
    $("mobileTransportMenu").addEventListener("click", (event) => event.stopPropagation());
    document.addEventListener("click", closeMobileTransportMenu);
    $("mobileBackToTopButton").addEventListener("click", () => {
      closeMobileTransportMenu();
      backToTop();
    });
    $("mobileFocusButton").addEventListener("click", () => {
      closeMobileTransportMenu();
      toggleFocus();
    });
    controlIds.forEach((id) => {
      $(id).addEventListener("input", (event) => {
        if (id === "marginLeft" || id === "marginRight") {
          const value = Number(event.target.value);
          changeMargins(state.marginsLinked ? { marginLeft: value, marginRight: value } : { [id]: value });
          showVisualAid(id);
          return;
        }
        state[id] = Number(event.target.value);
        setRangeProgress(event.target);
        applyState();
        showVisualAid(id);
        saveState([id]);
      });
      const row = $(id).closest(".setting-row, .speed-control");
      row.addEventListener("pointerenter", () => showVisualAid(id, true));
      row.addEventListener("pointerleave", () => hideVisualAid(260));
      $(id).addEventListener("focus", () => showVisualAid(id));
      $(id).addEventListener("blur", () => hideVisualAid(500));
    });
    colorIds.forEach((id) => {
      $(id).addEventListener("input", (event) => {
        state[id] = event.target.value;
        applyState();
        saveState([id]);
      });
    });
    $("showGuide").addEventListener("change", (event) => { state.showGuide = event.target.checked; applyState(); saveState(["showGuide"]); });
    elements.followRoomMirror.addEventListener("change", (event) => setFollowRoomMirror(event.target.checked));
    elements.displayFollowMirror.addEventListener("click", () => setFollowRoomMirror(!localView.followRoomMirror));
    [["mirrorHorizontal", "mirrorHorizontal"], ["mirrorVertical", "mirrorVertical"], ["displayMirrorHorizontal", "mirrorHorizontal"], ["displayMirrorVertical", "mirrorVertical"]].forEach(([id, key]) => {
      $(id).addEventListener("click", () => toggleMirror(key));
    });
    $("reverseScroll").addEventListener("click", toggleScrollDirection);
    elements.playButton.addEventListener("click", togglePlayback);
    $("speedDown").addEventListener("click", () => changeSpeed(-5));
    $("speedUp").addEventListener("click", () => changeSpeed(5));
    $("backToTopButton").addEventListener("click", backToTop);
    $("focusButton").addEventListener("click", toggleFocus);
    $("miniFocusButton").addEventListener("click", toggleFocus);
    $("clearButton").addEventListener("click", () => {
      if (isInlineEditing) exitInlineEdit();
      if (!state.script || window.confirm("确定清空当前提词稿吗？")) {
        backupDraft("清空前备份");
        state.script = ""; applyState(); saveState(["script"]); elements.scriptInput.focus();
      }
    });
    $("resetButton").addEventListener("click", () => {
      if (isInlineEditing) exitInlineEdit();
      if (window.confirm("恢复默认文字和全部设置吗？")) {
        backupDraft("重置前备份");
        stopPlayback(); state = { ...defaults }; elements.stage.scrollTop = 0; applyState(); saveState(sharedStateKeys);
      }
    });
    $("fullscreenButton").addEventListener("click", async () => {
      try {
        if (!fullscreenElement()) {
          const requestFullscreen = document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen;
          if (!requestFullscreen) throw new Error("Fullscreen API unavailable");
          await requestFullscreen.call(document.documentElement);
          if (!state.focusMode) { focusEnabledForFullscreen = true; toggleFocus(); }
        } else {
          await exitImmersiveMode();
        }
      } catch {
        if (!state.focusMode) toggleFocus();
      }
    });
    elements.exitImmersiveButton.addEventListener("click", exitImmersiveMode);
    const handleFullscreenChange = () => {
      $("fullscreenButton").innerHTML = fullscreenElement() ? "<span aria-hidden=\"true\">⛶</span> 退出全屏" : "<span aria-hidden=\"true\">⛶</span> 全屏提词";
      if (!fullscreenElement() && focusEnabledForFullscreen && state.focusMode) {
        focusEnabledForFullscreen = false;
        toggleFocus();
      }
      updateImmersiveControls();
      updateWakeLock();
    };
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    document.addEventListener("webkitfullscreenchange", handleFullscreenChange);
    document.addEventListener("keydown", (event) => {
      if ($("gamepadDialog").open) return;
      const interacting = event.target.matches("textarea, input, button, dialog") || (isInlineEditing && elements.promptContent.contains(event.target));
      if (event.code === "Space" && !interacting) { event.preventDefault(); togglePlayback(); }
      if (!interacting && event.key === "ArrowUp") { event.preventDefault(); changeSpeed(5); }
      if (!interacting && event.key === "ArrowDown") { event.preventDefault(); changeSpeed(-5); }
      if (!interacting && event.key.toLowerCase() === "r") { event.preventDefault(); backToTop(); }
      if (!interacting && event.key.toLowerCase() === "f") { event.preventDefault(); toggleFocus(); }
      if (!interacting && event.key === "Enter") $("fullscreenButton").click();
      if (event.key === "Escape") {
        if (!$("marginPopover").hidden) $("marginButton").focus();
        closeAppearancePopover();
      }
      if (event.key === "Escape" && state.focusMode && !document.fullscreenElement) toggleFocus();
    });
    document.addEventListener("visibilitychange", updateWakeLock);
    window.addEventListener("pagehide", () => {
      if (saveTimer) persistLocalState();
      sync?.flushStatePatch?.();
    });
    elements.stage.addEventListener("wheel", () => {
      beginManualScroll();
      finishManualScroll(140);
    }, { passive: true });
    elements.stage.addEventListener("keydown", (event) => {
      if (!["PageUp", "PageDown", "Home", "End"].includes(event.key)) return;
      beginManualScroll();
      finishManualScroll(160);
    });
    elements.stage.addEventListener("pointerdown", beginManualScroll, { passive: true });
    document.addEventListener("pointerup", () => finishManualScroll(80), { passive: true });
    document.addEventListener("pointercancel", () => finishManualScroll(80), { passive: true });
    elements.stage.addEventListener("scroll", () => {
      if (applyingRemotePlayback || !sync?.permissions?.controlProgress) return;
      if (performance.now() - lastRemoteScrollWriteAt < 80) return;
      if (isPlaying && !manualScrollActive) return;
      preciseScrollTop = elements.stage.scrollTop;
      if (manualScrollActive) {
        manualScrollChanged = true;
        broadcastManualProgress();
        return;
      }
      window.clearTimeout(manualProgressTimer);
      manualProgressTimer = window.setTimeout(() => sync.sendPlayback("seek", getPlaybackSnapshot()), 180);
    }, { passive: true });
  }

  bindEvents();
  bindRemoteControls();
  applyState();
  if (state.reverseScroll) requestAnimationFrame(() => {
    elements.stage.scrollTop = startScrollTop();
    preciseScrollTop = elements.stage.scrollTop;
  });
  renderDraftHistory();
  loadDraftHistory();
  if (window.ResizeObserver) {
    let previousStageWidth = elements.stage.clientWidth;
    const resizeObserver = new ResizeObserver(() => {
      const oldAnchor = getLineAnchor();
      applyResponsiveLayout();
      if (previousStageWidth && elements.stage.clientWidth !== previousStageWidth) {
        elements.stage.scrollTop = scrollTopForAnchor(oldAnchor);
        preciseScrollTop = elements.stage.scrollTop;
      }
      previousStageWidth = elements.stage.clientWidth;
    });
    resizeObserver.observe(elements.stage);
  }
  if (sync) {
    sync.setProviders(() => {
      const snapshot = {};
      sharedStateKeys.forEach((key) => { snapshot[key] = state[key]; });
      return snapshot;
    }, getPlaybackSnapshot);
    sync.addEventListener("remote-state", (event) => {
      applyingRemoteState = true;
      const previousReverseScroll = state.reverseScroll;
      const offset = readingOffset();
      const marginsChanged = ["marginLeft", "marginRight", "contentWidth"].some((key) => key in event.detail.patch);
      const currentAnchor = getLineAnchor();
      state = { ...state, ...event.detail.patch, ...normalizeMargins(state, event.detail.patch), focusMode: state.focusMode };
      applyState();
      if (state.reverseScroll !== previousReverseScroll) {
        elements.stage.scrollTop = scrollTopForAnchor(currentAnchor);
        preciseScrollTop = elements.stage.scrollTop;
        remotePlaybackAnchor = null;
        lastFrameTime = 0;
      }
      if (marginsChanged) restoreReadingOffset(offset);
      const persistentState = { ...state, focusMode: false };
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(persistentState));
        updateSaveStatus("本机已保存 · 云端已同步");
      } catch { updateSaveStatus("本机保存失败，请导出文稿", true); }
      applyingRemoteState = false;
    });
    sync.addEventListener("state-conflict", (event) => {
      backupDraft("同步冲突", state.script);
      if (event.detail?.script && event.detail.script !== state.script) backupDraft("同步冲突", event.detail.script);
      window.alert("检测到其他设备更新了文稿。你的版本已保存到“本机备份”，当前已显示房间最新版本。可从备份中恢复或导出比较。");
    });
    sync.addEventListener("remote-playback", (event) => applyRemotePlayback(event.detail));
    sync.addEventListener("state-synced", () => updateSaveStatus(persistenceFailed ? "本机保存失败 · 云端已同步" : "本机已保存 · 云端已同步", persistenceFailed));
    sync.addEventListener("display-mode", () => {
      if (isInlineEditing) exitInlineEdit();
      closeAppearancePopover();
    });
    sync.addEventListener("permissions", updateMirrorPermissions);
  }
})();
