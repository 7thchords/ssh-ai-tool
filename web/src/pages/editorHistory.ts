import type { Terminal } from '@xterm/xterm';

// Linux terminfo can omit smcup/rmcup. Supply them only for a Vim launch
// followed by a full-screen redraw. Never store typed keys or command lines.
function vimScreen(term: Terminal) {
  let pending = false;
  let synthetic = false;
  let prompt = '';
  let promptTail = '';
  let needsNewline = false;
  let tail = '';
  let pasteDisabled = false;
  let quitRequested = false;
  let previousZ = false;
  let atBottom = false;
  let lastRowCleared = false;
  const decoder = new TextDecoder();
  const enter = term.onKey(({ key }) => {
    if (synthetic) {
      // Both ':' and Escape clear the last row and restore the cursor.
      // Require an exit command before interpreting this as a teardown.
      const buffer = term.buffer.active;
      const line = buffer.getLine(term.rows - 1)?.translateToString(true) ?? '';
      quitRequested = (key === '\r' && /^:\s*(?:q(?:uit)?|qa(?:ll)?|wq(?:all)?|x(?:it|all)?|exit|cq(?:uit)?)!?\s*$/.test(line))
        || (previousZ && (key === 'Z' || key === 'Q'));
      previousZ = key === 'Z';
      atBottom = lastRowCleared = false;
      return;
    }
    if (key !== '\r' || term.buffer.active.type !== 'normal') return;
    const buffer = term.buffer.normal;
    let row = buffer.baseY + buffer.cursorY;
    let command = buffer.getLine(row)?.translateToString(true) ?? '';
    while (row > 0 && buffer.getLine(row)?.isWrapped) {
      command = (buffer.getLine(--row)?.translateToString(false) ?? '') + command;
    }
    const prefix = command.match(/^(.{2,160}?[#$%>] )/)?.[1];
    prompt = prefix ?? '';
    needsNewline = true;
    pending = /(?:^|[\s$#;|&/])(?:[gn]?vim(?:diff)?|vi|view|nvim)(?:\s|$)/.test(command);
  });

  // Keep incomplete CSI sequences across WebSocket frames. Pass the actual
  // alternate-screen controls through when Vim or a multiplexer provides them.
  function write(bytes: Uint8Array) {
    const data = tail + decoder.decode(bytes, { stream: true });
    tail = '';
    if (!pending && !synthetic) return term.write(data);
    const partial = /\x1b(?:\[[?0-9;]*)?$/.exec(data);
    if (partial && partial[0].length <= 48) tail = partial[0];
    const body = data.slice(0, data.length - tail.length);
    let start = 0;
    const switchScreen = (offset: number, active: boolean) => {
      const output = body.slice(start, offset);
      // Save the shell before any full-screen cursor movement. Some PTYs
      // already echoed Enter, others go straight into a full-screen redraw.
      const newline = active && needsNewline && !output.includes('\n') ? '\r\n' : '';
      const control = active ? '\x1b[?1049h' : '\x1b[?1049l\x1b[0m\x1b[?25h\r';
      term.write(output + newline + control);
      promptTail = '';
      start = offset;
      synthetic = active;
      pasteDisabled = quitRequested = previousZ = false;
      pending = atBottom = lastRowCleared = false;
    };
    // A plain Linux prompt can follow :q without rmcup or bracketed paste.
    // Keep only a partial match across packets. Do not consume the prompt.
    if (synthetic && prompt) {
      const combined = promptTail + body;
      // Restore at the first prompt so subsequent commands in the same packet survive.
      const pos = combined.indexOf(prompt);
      if (pos >= 0 && /(?:^|[\r\n]|\x1b\[[?0-9;]*[a-zA-Z]|\x07)$/.test(combined.slice(0, pos))) {
        const split = pos - promptTail.length;
        switchScreen(Math.max(0, split), false);
        term.write(combined.slice(pos));
        return;
      }
      let length = Math.min(prompt.length - 1, combined.length);
      while (length && !combined.endsWith(prompt.slice(0, length))) length--;
      promptTail = combined.slice(combined.length - length);
    }
    for (const match of body.matchAll(/\x1b\[[?0-9;]*[a-zA-Z]/g)) {
      const code = match[0];
      const index = match.index;
      if (/^\x1b\[\?(47|1047|1049)[hl]$/.test(code)) {
        if (synthetic) switchScreen(index, false);
        pending = false;
        break;
      }
      if (pending) {
        // CUP, HVP and setting scroll margins can all move the cursor home.
        if (code === '\x1b[?25l' || code === '\x1b[2J' || /^\x1b\[[0-9;]*[Hfr]$/.test(code)) {
          switchScreen(index, true);
        }
        else if (code === '\x1b[?2004h') pending = false;
        continue;
      }
      // Vim clears its status line and restores the cursor on teardown.
      // Readline also re-enables bracketed paste before drawing its prompt.
      if (code === '\x1b[?2004l') pasteDisabled = true;
      if (code === '\x1b[?2004h' && (pasteDisabled || quitRequested)) {
        switchScreen(index, false);
        break;
      }
      if (!quitRequested) continue;
      if (code === '\x1b[' + term.rows + ';1H' || code === '\x1b[' + term.rows + 'H') {
        atBottom = true;
      } else if (atBottom && (code === '\x1b[K' || code === '\x1b[0K' || code === '\x1b[J')) {
        lastRowCleared = true;
      } else if (lastRowCleared && atBottom && code === '\x1b[?25h') {
        switchScreen(index + code.length, false);
        break;
      } else if (code.endsWith('H') || code.endsWith('f') || code.endsWith('A') || code.endsWith('G') || code === '\x1b[2J') {
        atBottom = lastRowCleared = false;
      }
    }
    if (pending && body.includes('\n')) needsNewline = false;
    if (body.length > start) term.write(body.slice(start));
  }
  return { write, enter };
}

export function attachEditorHistory(term: Terminal, element: HTMLElement) {
  const screen = vimScreen(term);
  let review: HTMLPreElement | undefined;
  const close = () => {
    if (!review) return;
    const restoreFocus = document.activeElement === review;
    review.remove();
    if (restoreFocus && element.clientWidth) term.focus();
    review = undefined;
  };
  const changed = term.buffer.onBufferChange(close);
  const resized = term.onResize(close);
  const show = () => {
    const buffer = term.buffer.normal;
    const lines: string[] = [];
    for (let i = 0; i <= buffer.baseY + buffer.cursorY; i++) {
      const line = buffer.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    const panel = document.createElement('pre');
    panel.className = 'terminal-history';
    panel.setAttribute('aria-label', '终端历史');
    panel.tabIndex = -1;
    panel.textContent = lines.join('\n');
    element.append(panel);
    panel.focus({ preventScroll: true });
    panel.scrollTop = panel.scrollHeight;
    review = panel;
    return panel;
  };
  let forwarding = false;
  const wheel = (event: WheelEvent) => {
    if (forwarding || term.buffer.active.type !== 'alternate' || !event.deltaY || event.ctrlKey) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.shiftKey) {
      close();
      const up = event.deltaY < 0;
      if (term.modes.mouseTrackingMode === 'none') {
        const arrow = (term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + (up ? 'A' : 'B');
        term.input(arrow.repeat(3), true);
      } else {
        // Let xterm encode the wheel in the mouse protocol requested by Vim.
        const target = element.querySelector('.xterm-screen');
        const forwarded = new WheelEvent('wheel', {
          bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY,
          deltaY: event.deltaY, deltaMode: event.deltaMode,
        });
        forwarding = true;
        try {
          target?.dispatchEvent(forwarded);
        } finally {
          forwarding = false;
        }
      }
      return;
    }
    if (!review && event.deltaY > 0) return;
    const panel = review ?? show();
    const step = event.deltaMode === 2 ? panel.clientHeight : event.deltaMode === 1 ? 18 : 1;
    panel.scrollTop += event.deltaY * step;
    if (event.deltaY > 0 && panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 1) close();
  };
  const keydown = (event: KeyboardEvent) => {
    if (!review || event.isComposing || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close();
  };
  element.addEventListener('wheel', wheel, { capture: true, passive: false });
  element.addEventListener('keydown', keydown, true);
  return {
    write: screen.write,
    reviewing: () => !!review,
    selection: () => review ? window.getSelection()?.toString() ?? '' : undefined,
    dispose() {
      element.removeEventListener('wheel', wheel, true);
      element.removeEventListener('keydown', keydown, true);
      screen.enter.dispose();
      changed.dispose();
      resized.dispose();
      close();
    },
  };
}
