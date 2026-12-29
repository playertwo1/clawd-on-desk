"use strict";

(function initRoamFencePicker() {
  const STRINGS = {
    en: {
      title: "Choose Clawd's activity area",
      hint: "Drag to draw an area, click two opposite corners, or use the toolbar buttons to place, move, and resize without dragging. Keyboard: arrows create or move; Shift+arrows resize. The whole pet must fit inside.",
      confirm: "Use this area",
      cancel: "Cancel",
      tooSmall: "Too small",
      toolbarLabel: "Area controls",
      presetCenter: "Center area",
      moveLeft: "Move left",
      moveUp: "Move up",
      moveDown: "Move down",
      moveRight: "Move right",
      resizeNarrower: "Narrower",
      resizeWider: "Wider",
      resizeShorter: "Shorter",
      resizeTaller: "Taller",
      cornerPrompt: "First corner placed. Click an opposite corner to finish the area.",
    },
    zh: {
      title: "框选 Clawd 的活动范围",
      hint: "可拖动框选、依次点击两个对角点，或使用下方工具栏按钮免拖动创建、移动和缩放。键盘：方向键创建或移动，Shift+方向键缩放。范围必须放得下整个桌宠。",
      confirm: "使用此范围",
      cancel: "取消",
      tooSmall: "范围太小",
      toolbarLabel: "范围控制",
      presetCenter: "居中选区",
      moveLeft: "左移",
      moveUp: "上移",
      moveDown: "下移",
      moveRight: "右移",
      resizeNarrower: "变窄",
      resizeWider: "变宽",
      resizeShorter: "变矮",
      resizeTaller: "变高",
      cornerPrompt: "已放置第一个角点，请点击对角点完成范围选择。",
    },
    "zh-TW": {
      title: "框選 Clawd 的活動範圍",
      hint: "可拖曳框選、依序點擊兩個對角點，或使用下方工具列按鈕免拖曳建立、移動與縮放。鍵盤：方向鍵建立或移動，Shift+方向鍵縮放。範圍必須容納完整桌寵。",
      confirm: "使用此範圍",
      cancel: "取消",
      tooSmall: "範圍太小",
      toolbarLabel: "範圍控制",
      presetCenter: "置中選區",
      moveLeft: "左移",
      moveUp: "上移",
      moveDown: "下移",
      moveRight: "右移",
      resizeNarrower: "變窄",
      resizeWider: "變寬",
      resizeShorter: "變矮",
      resizeTaller: "變高",
      cornerPrompt: "已放置第一個角點，請點擊對角點完成範圍選擇。",
    },
    ko: {
      title: "Clawd 활동 영역 선택",
      hint: "드래그하거나 반대편 두 모서리를 차례로 클릭하고, 아래 도구 모음 버튼으로 드래그 없이 영역을 만들고 이동·크기 조절할 수 있습니다. 키보드: 화살표로 생성·이동, Shift+화살표로 크기 조절. 펫 전체가 들어가야 합니다.",
      confirm: "이 영역 사용",
      cancel: "취소",
      tooSmall: "영역이 너무 작음",
      toolbarLabel: "영역 조절",
      presetCenter: "가운데 영역",
      moveLeft: "왼쪽으로 이동",
      moveUp: "위로 이동",
      moveDown: "아래로 이동",
      moveRight: "오른쪽으로 이동",
      resizeNarrower: "너비 줄이기",
      resizeWider: "너비 늘리기",
      resizeShorter: "높이 줄이기",
      resizeTaller: "높이 늘리기",
      cornerPrompt: "첫 번째 모서리를 지정했습니다. 반대편 모서리를 클릭해 영역을 완성하세요.",
    },
    ja: {
      title: "Clawd の活動範囲を選択",
      hint: "ドラッグで描くほか、対角の2点をクリック、または下のツールバーボタンでドラッグせずに作成・移動・サイズ変更できます。キーボード：矢印キーで作成・移動、Shift+矢印でサイズ変更。ペット全体が収まる必要があります。",
      confirm: "この範囲を使う",
      cancel: "キャンセル",
      tooSmall: "範囲が小さすぎます",
      toolbarLabel: "範囲コントロール",
      presetCenter: "中央に作成",
      moveLeft: "左へ移動",
      moveUp: "上へ移動",
      moveDown: "下へ移動",
      moveRight: "右へ移動",
      resizeNarrower: "幅を狭く",
      resizeWider: "幅を広く",
      resizeShorter: "高さを低く",
      resizeTaller: "高さを高く",
      cornerPrompt: "1つ目の角を配置しました。対角の角をクリックして範囲を確定してください。",
    },
    "pt-BR": {
      title: "Escolher a área de atividade do Clawd",
      hint: "Arraste para desenhar, clique em dois cantos opostos ou use os botões da barra para criar, mover e redimensionar sem arrastar. Teclado: setas criam ou movem; Shift+setas redimensionam. O pet inteiro precisa caber.",
      confirm: "Usar esta área",
      cancel: "Cancelar",
      tooSmall: "Área pequena demais",
      toolbarLabel: "Controles de área",
      presetCenter: "Área central",
      moveLeft: "Mover para a esquerda",
      moveUp: "Mover para cima",
      moveDown: "Mover para baixo",
      moveRight: "Mover para a direita",
      resizeNarrower: "Mais estreita",
      resizeWider: "Mais larga",
      resizeShorter: "Mais baixa",
      resizeTaller: "Mais alta",
      cornerPrompt: "Primeiro canto definido. Clique em um canto oposto para concluir a área.",
    },
    es: {
      title: "Elegir el área de actividad de Clawd",
      hint: "Arrastra para dibujar, haz clic en dos esquinas opuestas o usa los botones de la barra para crear, mover y redimensionar sin arrastrar. Teclado: las flechas crean o mueven; Mayús+flechas cambian el tamaño. La mascota debe caber por completo.",
      confirm: "Usar esta área",
      cancel: "Cancelar",
      tooSmall: "El área es demasiado pequeña",
      toolbarLabel: "Controles de área",
      presetCenter: "Área centrada",
      moveLeft: "Mover a la izquierda",
      moveUp: "Mover hacia arriba",
      moveDown: "Mover hacia abajo",
      moveRight: "Mover a la derecha",
      resizeNarrower: "Más estrecha",
      resizeWider: "Más ancha",
      resizeShorter: "Más baja",
      resizeTaller: "Más alta",
      cornerPrompt:
        "Primera esquina colocada. Haz clic en una esquina opuesta para completar el área.",
    },
  };
  const api = window.roamFencePickerAPI;
  const geometry = window.roamFencePickerGeometry;
  const selectionElement = document.getElementById("selection");
  const sizeElement = document.getElementById("selection-size");
  const cornerAnchorElement = document.getElementById("corner-anchor");
  const titleElement = document.getElementById("title");
  const hintElement = document.getElementById("hint");
  const confirmButton = document.getElementById("confirm");
  const cancelButton = document.getElementById("cancel");
  const toolbarElement = document.getElementById("picker-toolbar");
  const presetCenterButton = document.getElementById("preset-center");
  const moveLeftButton = document.getElementById("move-left");
  const moveUpButton = document.getElementById("move-up");
  const moveDownButton = document.getElementById("move-down");
  const moveRightButton = document.getElementById("move-right");
  const resizeNarrowerButton = document.getElementById("resize-narrower");
  const resizeWiderButton = document.getElementById("resize-wider");
  const resizeShorterButton = document.getElementById("resize-shorter");
  const resizeTallerButton = document.getElementById("resize-taller");
  const adjustButtons = [
    moveLeftButton,
    moveUpButton,
    moveDownButton,
    moveRightButton,
    resizeNarrowerButton,
    resizeWiderButton,
    resizeShorterButton,
    resizeTallerButton,
  ].filter(Boolean);
  let context = null;
  let strings = STRINGS.en;
  let selection = null;
  let start = null;
  let initialSelection = null;
  let dragMode = "draw";
  let dragging = false;
  let pointerMoved = false;
  let pendingCorner = null;
  let activePointerId = null;
  const KEYBOARD_STEP = 10;
  const CLICK_MOVE_THRESHOLD = 4;
  const ANNOUNCE_DEBOUNCE_MS = 150;
  let announceTimer = null;
  let lastValidityState = null;

  function clearPendingAnnouncement() {
    if (announceTimer !== null) {
      clearTimeout(announceTimer);
      announceTimer = null;
    }
  }

  function announceNow(message) {
    if (!message) return;
    clearPendingAnnouncement();
    const announcer = window.ClawdLiveAnnouncer;
    if (announcer && typeof announcer.announcePolite === "function") {
      announcer.announcePolite(message);
    }
  }

  function announceSelectionStatus(message) {
    if (!message) return;
    clearPendingAnnouncement();
    announceTimer = setTimeout(() => {
      announceTimer = null;
      const announcer = window.ClawdLiveAnnouncer;
      if (announcer && typeof announcer.announcePolite === "function") {
        announcer.announcePolite(message);
      }
    }, ANNOUNCE_DEBOUNCE_MS);
  }

  function renderCornerAnchor() {
    if (!cornerAnchorElement) return;
    if (!pendingCorner) {
      cornerAnchorElement.style.display = "none";
      return;
    }
    cornerAnchorElement.style.display = "block";
    cornerAnchorElement.style.left = `${pendingCorner.x}px`;
    cornerAnchorElement.style.top = `${pendingCorner.y}px`;
  }

  function clearPendingCorner() {
    pendingCorner = null;
    renderCornerAnchor();
  }

  function syncAdjustButtonsDisabled() {
    const disabled = !selection;
    for (const btn of adjustButtons) {
      btn.disabled = disabled;
    }
  }

  function isSelectionValid() {
    return (
      !!selection &&
      !!context &&
      selection.width >= context.minimumSize.width &&
      selection.height >= context.minimumSize.height
    );
  }

  function renderSelection(options = {}) {
    syncAdjustButtonsDisabled();
    if (!selection) {
      selectionElement.style.display = "none";
      confirmButton.disabled = true;
      lastValidityState = null;
      clearPendingAnnouncement();
      return;
    }
    selectionElement.style.display = "block";
    selectionElement.style.left = `${selection.x}px`;
    selectionElement.style.top = `${selection.y}px`;
    selectionElement.style.width = `${selection.width}px`;
    selectionElement.style.height = `${selection.height}px`;
    selectionElement.classList.toggle("editing", !dragging || dragMode !== "draw");
    const valid = isSelectionValid();
    selectionElement.classList.toggle("invalid", !valid);
    const statusText = valid
      ? `${Math.round(selection.width)} × ${Math.round(selection.height)}`
      : `${strings.tooSmall} · ${Math.round(selection.width)} × ${Math.round(selection.height)}`;
    sizeElement.textContent = statusText;
    confirmButton.disabled = !valid;
    const validityChanged = lastValidityState !== null && lastValidityState !== valid;
    lastValidityState = valid;
    if (options.announce === true || (validityChanged && !dragging)) {
      announceSelectionStatus(statusText);
    }
  }

  function pointerPoint(event) {
    return {
      x: Math.min(Math.round(context.workArea.width), Math.max(0, Math.round(event.clientX))),
      y: Math.min(Math.round(context.workArea.height), Math.max(0, Math.round(event.clientY))),
    };
  }

  function updateFromPoint(point) {
    selection = geometry.updateSelection(
      dragMode,
      start,
      point,
      initialSelection,
      context.workArea
    );
    renderSelection();
  }

  function updateHoverCursor(point) {
    const mode = geometry.hitTestSelection(selection, point);
    document.body.style.cursor = geometry.cursorForMode(mode);
  }

  function finishPointerInteraction(event) {
    if (!dragging || activePointerId === null || event.pointerId !== activePointerId) return;
    const pointerId = activePointerId;
    const point = context ? pointerPoint(event) : null;
    dragging = false;
    pointerMoved = false;
    activePointerId = null;
    start = null;
    initialSelection = null;
    try {
      document.body.releasePointerCapture(pointerId);
    } catch {}
    renderSelection();
    if (point) updateHoverCursor(point);
  }

  function completePointerUp(event) {
    if (!dragging || activePointerId === null || event.pointerId !== activePointerId) return;
    const pointerId = activePointerId;
    const point = context ? pointerPoint(event) : null;
    const origin = start;
    const prevSelection = initialSelection;
    const wasMoved = pointerMoved;
    const mode = dragMode;
    dragging = false;
    pointerMoved = false;
    activePointerId = null;
    start = null;
    initialSelection = null;
    try {
      document.body.releasePointerCapture(pointerId);
    } catch {}
    if (!point || !origin) {
      renderSelection();
      return;
    }
    if (wasMoved) {
      clearPendingCorner();
      selection = geometry.updateSelection(mode, origin, point, prevSelection, context.workArea);
      renderSelection();
      updateHoverCursor(point);
      return;
    }
    if (pendingCorner) {
      const firstCorner = pendingCorner;
      clearPendingCorner();
      selection = geometry.updateSelection("draw", firstCorner, point, null, context.workArea);
      renderSelection({ announce: true });
      updateHoverCursor(point);
      return;
    }
    selection = prevSelection;
    pendingCorner = point;
    renderCornerAnchor();
    renderSelection();
    announceNow(strings.cornerPrompt);
    updateHoverCursor(point);
  }

  function createCenteredSelection() {
    clearPendingCorner();
    const areaWidth = Math.max(1, Math.round(context.workArea.width));
    const areaHeight = Math.max(1, Math.round(context.workArea.height));
    const width = Math.min(
      areaWidth,
      Math.max(Math.ceil(context.minimumSize.width), Math.round(areaWidth / 2))
    );
    const height = Math.min(
      areaHeight,
      Math.max(Math.ceil(context.minimumSize.height), Math.round(areaHeight / 2))
    );
    selection = {
      x: Math.round((areaWidth - width) / 2),
      y: Math.round((areaHeight - height) / 2),
      width,
      height,
    };
    renderSelection({ announce: true });
    document.body.style.cursor = "move";
  }

  function moveSelectionBy(dx, dy) {
    if (!context || dragging) return false;
    if (!selection) {
      createCenteredSelection();
      return true;
    }
    clearPendingCorner();
    const initial = { ...selection };
    const startPoint = { x: initial.x, y: initial.y };
    selection = geometry.updateSelection(
      "move",
      startPoint,
      { x: startPoint.x + dx, y: startPoint.y + dy },
      initial,
      context.workArea
    );
    document.body.style.cursor = "move";
    renderSelection({ announce: true });
    return true;
  }

  function resizeSelectionBy(dx, dy) {
    if (!context || dragging) return false;
    if (!selection) {
      createCenteredSelection();
      return true;
    }
    clearPendingCorner();
    const initial = { ...selection };
    const mode = dx ? "e" : "s";
    const startPoint = {
      x: initial.x + initial.width,
      y: initial.y + initial.height,
    };
    selection = geometry.updateSelection(
      mode,
      startPoint,
      { x: startPoint.x + dx, y: startPoint.y + dy },
      initial,
      context.workArea
    );
    document.body.style.cursor = geometry.cursorForMode(mode);
    renderSelection({ announce: true });
    return true;
  }

  function handleArrowKey(event) {
    const delta = {
      ArrowLeft: { x: -KEYBOARD_STEP, y: 0 },
      ArrowRight: { x: KEYBOARD_STEP, y: 0 },
      ArrowUp: { x: 0, y: -KEYBOARD_STEP },
      ArrowDown: { x: 0, y: KEYBOARD_STEP },
    }[event.key];
    if (!delta || !context || dragging) return false;
    if (!selection) {
      createCenteredSelection();
      return true;
    }
    return event.shiftKey ? resizeSelectionBy(delta.x, delta.y) : moveSelectionBy(delta.x, delta.y);
  }

  document.body.addEventListener("pointerdown", (event) => {
    const target = event.target;
    if (
      !context ||
      event.button !== 0 ||
      (target && typeof target.closest === "function" && target.closest("#actions"))
    )
      return;
    if (activePointerId !== null) {
      if (event.pointerId !== activePointerId) return;
      // Recover if an earlier stream lost its terminal event. A fresh down from
      // the same physical mouse is authoritative and starts a new transaction.
      finishPointerInteraction(event, false);
    }
    dragging = true;
    pointerMoved = false;
    activePointerId = event.pointerId;
    start = pointerPoint(event);
    initialSelection = selection ? { ...selection } : null;
    dragMode = geometry.hitTestSelection(selection, start);
    document.body.style.cursor = geometry.cursorForMode(dragMode);
    try {
      document.body.setPointerCapture(event.pointerId);
    } catch {}
  });
  document.body.addEventListener("pointermove", (event) => {
    if (!context) return;
    const point = pointerPoint(event);
    if (!dragging || !start) {
      updateHoverCursor(point);
      return;
    }
    if (event.pointerId !== activePointerId) return;
    if (!pointerMoved) {
      const distance = Math.hypot(point.x - start.x, point.y - start.y);
      if (distance <= CLICK_MOVE_THRESHOLD) return;
      pointerMoved = true;
      clearPendingCorner();
    }
    updateFromPoint(point);
  });
  document.body.addEventListener("pointerup", (event) => completePointerUp(event));
  // A normal capture release also emits lostpointercapture, sometimes after a
  // new mouse gesture has already reused the same pointerId. Treating that
  // delayed event as cancellation can roll the new drag back to its start.
  // pointercancel is the authoritative interruption signal; keep the last
  // visible rectangle instead of surprising the user with an undo.
  document.body.addEventListener("pointercancel", (event) =>
    finishPointerInteraction(event, false)
  );
  if (presetCenterButton) {
    presetCenterButton.addEventListener("click", () => {
      if (!context || dragging) return;
      createCenteredSelection();
    });
  }
  const toolbarButtonActions = [
    [moveLeftButton, () => moveSelectionBy(-KEYBOARD_STEP, 0)],
    [moveUpButton, () => moveSelectionBy(0, -KEYBOARD_STEP)],
    [moveDownButton, () => moveSelectionBy(0, KEYBOARD_STEP)],
    [moveRightButton, () => moveSelectionBy(KEYBOARD_STEP, 0)],
    [resizeNarrowerButton, () => resizeSelectionBy(-KEYBOARD_STEP, 0)],
    [resizeWiderButton, () => resizeSelectionBy(KEYBOARD_STEP, 0)],
    [resizeShorterButton, () => resizeSelectionBy(0, -KEYBOARD_STEP)],
    [resizeTallerButton, () => resizeSelectionBy(0, KEYBOARD_STEP)],
  ];
  for (const [btn, action] of toolbarButtonActions) {
    if (btn) {
      btn.addEventListener("click", () => {
        if (!selection || !context || dragging) return;
        action();
      });
    }
  }
  confirmButton.addEventListener("click", () => {
    if (isSelectionValid()) api.confirm(selection);
  });
  cancelButton.addEventListener("click", () => api.cancel());
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      api.cancel();
      return;
    }
    const target = event.target;
    const nativeButtonAction =
      target && typeof target.closest === "function" && target.closest("button");
    if (!nativeButtonAction && handleArrowKey(event)) {
      event.preventDefault();
      return;
    }
    if (event.key === "Enter" && !dragging && !nativeButtonAction && isSelectionValid()) {
      event.preventDefault();
      api.confirm(selection);
    }
  });

  function applyToolbarStrings() {
    if (toolbarElement && typeof toolbarElement.setAttribute === "function") {
      toolbarElement.setAttribute("aria-label", strings.toolbarLabel);
    }
    const labeledButtons = [
      [presetCenterButton, strings.presetCenter],
      [moveLeftButton, strings.moveLeft],
      [moveUpButton, strings.moveUp],
      [moveDownButton, strings.moveDown],
      [moveRightButton, strings.moveRight],
      [resizeNarrowerButton, strings.resizeNarrower],
      [resizeWiderButton, strings.resizeWider],
      [resizeShorterButton, strings.resizeShorter],
      [resizeTallerButton, strings.resizeTaller],
    ];
    for (const [btn, label] of labeledButtons) {
      if (btn) {
        btn.textContent = label;
      }
    }
  }

  api.onState((nextContext) => {
    context = nextContext;
    strings = STRINGS[context.lang] || STRINGS.en;
    document.documentElement.lang = context.lang;
    titleElement.textContent = strings.title;
    hintElement.textContent = strings.hint;
    confirmButton.textContent = strings.confirm;
    cancelButton.textContent = strings.cancel;
    applyToolbarStrings();
    dragging = false;
    pointerMoved = false;
    activePointerId = null;
    start = null;
    initialSelection = null;
    selection = null;
    clearPendingCorner();
    renderSelection();
    document.body.style.cursor = "crosshair";
    api.applied();
  });
  api.ready();
})();
