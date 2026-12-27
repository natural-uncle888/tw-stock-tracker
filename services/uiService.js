/* UI Rev2 — presentation-only controls. Native fields remain the Vue v-model source of truth. */
(function (window) {
  'use strict';
  const pickerStates = new WeakMap();
  const modals = [];
  let sequence = 0;
  let active = null;
  const doc = window.document;
  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const button = (className, text, label) => {
    const node = el('button', className, text);
    node.type = 'button';
    if (label) node.setAttribute('aria-label', label);
    return node;
  };
  function visible(node) {
    return !!node && node.isConnected && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
  }
  function focus(node) {
    if (visible(node)) {
      try { node.focus({ preventScroll: true }); } catch (_) { node.focus(); }
    }
  }
  function localDate(d = new Date()) {
    return String(d.getFullYear()).padStart(4, '0') + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function parseDate(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
    if (!match) return null;
    const d = new Date(0);
    d.setFullYear(+match[1], +match[2] - 1, +match[3]);
    d.setHours(12, 0, 0, 0);
    return localDate(d) === value ? d : null;
  }
  function allowedDate(native, value) {
    return (!native.min || value >= native.min) && (!native.max || value <= native.max);
  }
  function currentModal() {
    return modals.filter(item => visible(item.root)).sort((a,b) => b.z - a.z)[0] || null;
  }
  function lockScroll() {
    doc.documentElement.classList.toggle('stock-ui-scroll-lock', !!active || !!currentModal());
  }
  function focusables(panel) {
    return Array.from(panel.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'))
      .filter(node => node.tabIndex >= 0 && visible(node) && !node.closest('[aria-hidden="true"]'));
  }
  function trapTab(event, panel) {
    const nodes = focusables(panel), first = nodes[0], last = nodes[nodes.length - 1];
    if (!first) { event.preventDefault(); focus(panel); return; }
    const current = doc.activeElement;
    if (!panel.contains(current) || current === panel || (event.shiftKey && current === first) || (!event.shiftKey && current === last)) {
      event.preventDefault(); focus(event.shiftKey ? last : first);
    }
  }

  // A single site-owned picker layer prevents native OS dropdowns and calendars.
  function sync(state) {
    if (!state || !state.native.isConnected) return;
    const n = state.native;
    const isDate = state.isDate;
    const item = n.options && n.options[n.selectedIndex];
    const text = isDate ? (n.value ? n.value.replace(/-/g, '/') : '選擇日期') : (item ? item.textContent.trim() : '請選擇');
    state.value.textContent = text;
    state.trigger.disabled = n.disabled || n.readOnly;
    state.trigger.classList.toggle('is-placeholder', isDate ? !n.value : !item);
    state.trigger.setAttribute('aria-label', state.label + '：' + text);
    if (state.trigger.disabled && active && active.state === state) closePicker(false);
  }
  function closePicker(restore = true) {
    if (!active) return;
    const prior = active;
    active = null;
    prior.state.trigger.setAttribute('aria-expanded', 'false');
    prior.state.trigger.removeAttribute('aria-controls');
    prior.layer.remove();
    lockScroll();
    if (restore) focus(prior.state.trigger);
  }
  function commit(state, value, isIndex = false) {
    const native = state.native;
    if (!native.isConnected || native.disabled || native.readOnly) { closePicker(false); return; }
    if (isIndex) {
      const option = native.options[value];
      if (!option || option.disabled || option.parentElement.disabled) return;
      native.selectedIndex = value;
    } else {
      if (value && (!parseDate(value) || !allowedDate(native, value))) return;
      native.value = value;
    }
    closePicker();
    // Keep all original Vue v-model modifiers, dynamic values, watchers and @change handlers.
    native.dispatchEvent(new Event('input', { bubbles: true }));
    native.dispatchEvent(new Event('change', { bubbles: true }));
    sync(state);
    window.Vue.nextTick(() => sync(state));
  }
  function positionPicker() {
    if (!active) return;
    if (!visible(active.state.trigger)) { closePicker(false); return; }
    if (window.matchMedia('(max-width: 767px)').matches) {
      active.panel.style.removeProperty('top');
      active.panel.style.removeProperty('left');
      active.panel.style.removeProperty('width');
      return;
    }
    const { state, panel } = active;
    const r = state.trigger.getBoundingClientRect(), margin = 12;
    const width = Math.min(window.innerWidth - margin * 2, state.isDate ? 360 : Math.max(286, r.width));
    panel.style.width = width + 'px';
    const h = panel.getBoundingClientRect().height;
    const top = r.bottom + h + 8 <= window.innerHeight - margin ? r.bottom + 8 :
      r.top - h - 8 >= margin ? r.top - h - 8 : Math.max(margin, (window.innerHeight - h) / 2);
    panel.style.top = Math.max(margin, Math.min(top, window.innerHeight - h - margin)) + 'px';
    panel.style.left = Math.max(margin, Math.min(r.left, window.innerWidth - width - margin)) + 'px';
  }
  function renderSelect(state, body) {
    const choices = el('div', 'stock-choice-list');
    choices.setAttribute('role', 'group');
    choices.setAttribute('aria-label', state.label);
    Array.from(state.native.options).forEach((option, index) => {
      const selected = index === state.native.selectedIndex;
      const choice = button('stock-choice' + (selected ? ' is-selected' : ''), null);
      choice.append(el('span', 'stock-choice-text', option.textContent.trim()), el('span', 'stock-choice-check', selected ? '✓' : ''));
      choice.disabled = option.disabled || !!option.parentElement.disabled;
      choice.setAttribute('aria-pressed', String(selected));
      choice.addEventListener('click', () => commit(state, index, true));
      choices.append(choice);
    });
    if (!choices.children.length) choices.append(el('p', 'stock-picker-empty', '目前沒有可選項目'));
    body.append(choices);
    return () => focus(choices.querySelector('.is-selected:not(:disabled)') || choices.querySelector('button:not(:disabled)') || active?.panel);
  }
  function renderCalendar(state, body) {
    const n = state.native;
    let current = parseDate(n.value) || new Date();
    let year = current.getFullYear(), month = current.getMonth(), mode = 'day';
    let block = Math.floor(year / 12) * 12;
    const today = localDate();
    const header = el('div', 'stock-cal-nav');
    const grid = el('div', 'stock-cal-grid');
    const footer = el('div', 'stock-cal-footer');
    const clear = button('stock-cal-clear', '清除日期');
    const now = button('stock-cal-today', '今天');
    clear.disabled = n.required;
    now.disabled = !allowedDate(n, today);
    clear.addEventListener('click', () => commit(state, ''));
    now.addEventListener('click', () => commit(state, today));
    footer.append(clear, now);
    body.append(header, grid, footer);

    function nav(delta) {
      if (mode === 'year') block += 12 * delta;
      else if (mode === 'month') year += delta;
      else {
        month += delta;
        if (month < 0) { month = 11; year--; }
        if (month > 11) { month = 0; year++; }
      }
      render(true);
    }
    function render(refocus = false) {
      header.replaceChildren(); grid.replaceChildren();
      grid.className = 'stock-cal-grid' + (mode === 'day' ? ' stock-cal-days' : ' stock-cal-periods');
      const previous = button('stock-cal-arrow', '‹', mode === 'day' ? '上個月' : '上一個區間');
      const next = button('stock-cal-arrow', '›', mode === 'day' ? '下個月' : '下一個區間');
      const switcher = button('stock-cal-period', mode === 'day' ? year + ' 年 ' + (month + 1) + ' 月' : mode === 'month' ? year + ' 年' : block + ' – ' + (block + 11), '切換年月選擇');
      previous.addEventListener('click', () => nav(-1)); next.addEventListener('click', () => nav(1));
      switcher.addEventListener('click', () => {
        if (mode === 'day') mode = 'month';
        else if (mode === 'month') { mode = 'year'; block = Math.floor(year / 12) * 12; }
        else mode = 'day';
        render(true);
      });
      header.append(previous, switcher, next);
      if (mode === 'year') {
        for (let y = block; y < block + 12; y++) {
          const option = button('stock-cal-cell' + (y === year ? ' is-selected' : ''), String(y));
          option.disabled = y < 1 || y > 9999;
          option.addEventListener('click', () => { year = y; mode = 'month'; render(true); });
          grid.append(option);
        }
      } else if (mode === 'month') {
        for (let m = 0; m < 12; m++) {
          const option = button('stock-cal-cell' + (m === month ? ' is-selected' : ''), (m + 1) + ' 月');
          option.addEventListener('click', () => { month = m; mode = 'day'; render(true); });
          grid.append(option);
        }
      } else {
        ['日','一','二','三','四','五','六'].forEach(d => grid.append(el('span', 'stock-cal-weekday', d)));
        const first = new Date(0); first.setFullYear(year, month, 1); first.setHours(12,0,0,0);
        const last = new Date(0); last.setFullYear(year, month + 1, 0); last.setHours(12,0,0,0);
        for (let i = 0; i < first.getDay(); i++) grid.append(el('span', 'stock-cal-spacer'));
        for (let d = 1; d <= last.getDate(); d++) {
          const value = String(year).padStart(4,'0') + '-' + String(month+1).padStart(2,'0') + '-' + String(d).padStart(2,'0');
          const day = button('stock-cal-cell' + (value === n.value ? ' is-selected' : '') + (value === today ? ' is-today' : ''), String(d), value);
          day.dataset.date = value;
          day.setAttribute('aria-pressed', String(value === n.value));
          if (value === today) day.setAttribute('aria-current', 'date');
          day.disabled = !allowedDate(n, value);
          day.addEventListener('click', () => commit(state, value));
          grid.append(day);
        }
      }
      positionPicker();
      if (refocus) focus(grid.querySelector('.is-selected:not(:disabled)') || grid.querySelector('.is-today:not(:disabled)') || grid.querySelector('button:not(:disabled)') || switcher);
    }
    render();
    return () => focus(grid.querySelector('.is-selected:not(:disabled)') || grid.querySelector('.is-today:not(:disabled)') || grid.querySelector('button:not(:disabled)') || header.querySelector('button'));
  }
  function openPicker(state) {
    if (state.trigger.disabled) return;
    if (active) closePicker(false);
    const layer = el('div', 'stock-picker-layer');
    const panel = el('section', 'stock-picker-panel' + (state.isDate ? ' stock-picker-calendar' : ''));
    const id = 'stock-picker-' + (++sequence);
    panel.id = id;
    panel.tabIndex = -1;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', id + '-title');
    const head = el('header', 'stock-picker-header');
    const title = el('h2', '', state.label); title.id = id+'-title';
    const exit = button('stock-picker-exit', '×', '關閉選擇器');
    exit.addEventListener('click', () => closePicker());
    const handle = el('div', 'stock-picker-handle'); handle.setAttribute('aria-hidden','true');
    head.append(title, exit);
    const body = el('div', 'stock-picker-body');
    panel.append(handle, head, body);
    layer.append(panel);
    layer.addEventListener('click', event => { if (event.target === layer) closePicker(); });
    doc.body.append(layer);
    active = { state, layer, panel };
    state.trigger.setAttribute('aria-expanded','true');
    state.trigger.setAttribute('aria-controls',id);
    lockScroll();
    const focusInitial = state.isDate ? renderCalendar(state, body) : renderSelect(state, body);
    positionPicker(); focusInitial();
  }
  const picker = {
    mounted(native, binding) {
      const isDate = native.type === 'date';
      const originalClasses = native.className;
      const compact = isDate && originalClasses.includes('bg-transparent');
      const trigger = button(originalClasses + ' stock-picker-trigger' + (compact ? ' stock-picker-range' : '') + (originalClasses.includes('pl-11') ? ' stock-picker-leading' : ''), null);
      trigger.dataset.pickerKind = isDate ? 'date' : 'select';
      trigger.setAttribute('aria-haspopup','dialog');
      trigger.setAttribute('aria-expanded','false');
      const value = el('span','stock-picker-value');
      const glyph = el('span','stock-picker-indicator',isDate ? '▦' : '⌄');
      glyph.setAttribute('aria-hidden','true');
      trigger.append(value,glyph);
      native.setAttribute('data-stock-native','true');
      native.setAttribute('aria-hidden','true');
      native.tabIndex = -1;
      native.insertAdjacentElement('afterend', trigger);
      const state = { native, trigger, value, isDate, label: String(binding.value || (isDate ? '日期' : '選擇')) };
      pickerStates.set(native,state);
      trigger.addEventListener('click', () => openPicker(state));
      trigger.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); openPicker(state); }
      });
      native.addEventListener('change', () => sync(state));
      window.Vue.nextTick(() => sync(state));
    },
    updated(native) { window.Vue.nextTick(() => sync(pickerStates.get(native))); },
    beforeUnmount(native) {
      const state = pickerStates.get(native);
      if (!state) return;
      if (active && active.state === state) closePicker(false);
      state.trigger.remove(); pickerStates.delete(native);
    }
  };

  // All existing view dialogs share a layer, safe-area height, scroll lock and focus handling.
  const modal = {
    mounted(root, binding) {
      const panel = root.querySelector(':scope > .stock-ui-panel');
      if (!panel) return;
      const priority = root.classList.contains('stock-vue-dialog-overlay') ? 100000 : 2000;
      const item = { root, panel, z: priority + (++sequence), previous: doc.activeElement };
      root.style.setProperty('--stock-ui-z', item.z);
      if (!panel.hasAttribute('role')) panel.setAttribute('role','dialog');
      if (!panel.hasAttribute('aria-label') && !panel.hasAttribute('aria-labelledby')) panel.setAttribute('aria-label',String(binding.value || '功能視窗'));
      panel.setAttribute('aria-modal','true'); panel.tabIndex = -1;
      modals.push(item);
      root.querySelectorAll('.stock-ui-close').forEach(b => { if (!b.hasAttribute('aria-label')) b.setAttribute('aria-label','關閉'); });
      lockScroll();
      window.Vue.nextTick(() => {
        lockScroll();
        if (currentModal() === item && !active && !doc.querySelector('.stock-dialog-overlay')) focus(panel);
      });
    },
    beforeUnmount(root) {
      const index = modals.findIndex(item => item.root === root);
      if (index < 0) return;
      const item = modals[index], wasTop = currentModal() === item;
      if (active && root.contains(active.state.trigger)) closePicker(false);
      modals.splice(index,1);
      window.Vue.nextTick(() => {
        lockScroll();
        if (!wasTop || active || doc.querySelector('.stock-dialog-overlay')) return;
        const top = currentModal();
        if (visible(item.previous) && (!top || top.root.contains(item.previous))) focus(item.previous);
        else if (top) focus(top.panel);
      });
    }
  };
  doc.addEventListener('keydown', event => {
    if (active) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); closePicker(); return; }
      if (event.key === 'Tab') { trapTab(event, active.panel); return; }
      const container = doc.activeElement.closest?.('.stock-choice-list,.stock-cal-grid');
      if (container && active.panel.contains(container)) {
        const keys = ['ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Home','End'];
        if (keys.includes(event.key)) {
          const nodes = Array.from(container.querySelectorAll('button:not(:disabled)'));
          const index = nodes.indexOf(doc.activeElement);
          const columns = container.classList.contains('stock-cal-days') ? 7 : container.classList.contains('stock-cal-periods') ? 3 : 1;
          const shift = {ArrowDown:columns,ArrowUp:-columns,ArrowLeft:-1,ArrowRight:1}[event.key] || 0;
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length-1 : Math.max(0,Math.min(nodes.length-1,index+shift));
          if (nodes[next]) { event.preventDefault(); focus(nodes[next]); }
        }
      }
      return;
    }
    // StockDialog already owns keyboard handling for its queued alerts/prompts.
    if (doc.querySelector('.stock-dialog-overlay')) return;
    const top = currentModal();
    if (!top) return;
    if (event.key === 'Tab') trapTab(event,top.panel);
    if (event.key === 'Escape') {
      const dismiss = Array.from(top.root.querySelectorAll('[data-ui-dismiss]')).find(b => !b.disabled && visible(b));
      if (dismiss) { event.preventDefault(); event.stopPropagation(); dismiss.click(); }
    }
  },true);
  // visualViewport also responds when a mobile keyboard covers the lower half of the display.
  function viewportChanged() {
    const viewport = window.visualViewport;
    if (viewport && Math.abs(viewport.scale - 1) < .02) {
      doc.documentElement.style.setProperty('--stock-ui-visible-height', Math.round(viewport.height) + 'px');
      doc.documentElement.style.setProperty('--stock-ui-visible-top', Math.round(viewport.offsetTop) + 'px');
    } else {
      doc.documentElement.style.removeProperty('--stock-ui-visible-height');
      doc.documentElement.style.removeProperty('--stock-ui-visible-top');
    }
    lockScroll(); positionPicker();
  }
  window.addEventListener('resize', viewportChanged);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', viewportChanged);
    window.visualViewport.addEventListener('scroll', viewportChanged);
  }
  viewportChanged();
  window.StockUI = Object.freeze({ picker, modal });
})(window);
