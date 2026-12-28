// ガイドページ（/guide/）: MCP サーバー用 API キーの発行 UI
// POST /api/keys を呼び、返ってきた生キーを一度だけ表示する（CSP script-src 'self' のため外部 JS）。
// 長さの上限など入力の丸めはサーバー側（routes/keys.js）でも行う。ここは補助のみ。
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var issueBtn = $('api-key-issue-btn');
  var labelInput = $('api-key-label');
  var resultBox = $('api-key-result');
  var valueEl = $('api-key-value');
  var copyBtn = $('api-key-copy-btn');
  var errorEl = $('api-key-error');
  var requesting = false;
  var copyTimer = null;

  function showError(message) {
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearError() {
    if (!errorEl) return;
    errorEl.textContent = '';
    errorEl.hidden = true;
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* 環境によっては失敗する（表示は残っているので手動コピー可能） */ }
    document.body.removeChild(ta);
  }

  function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { fallbackCopy(text); });
    }
    fallbackCopy(text);
    return Promise.resolve();
  }

  async function issueKey() {
    if (requesting || !issueBtn) return;
    requesting = true;
    issueBtn.disabled = true;
    clearError();
    try {
      var payload = {};
      var label = labelInput && typeof labelInput.value === 'string' ? labelInput.value.trim() : '';
      if (label) payload.label = label;

      var res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (res.status === 429) {
        showError('発行回数が上限に達しました。1時間に5件まで発行できます。しばらく待ってから再度お試しください。');
        return;
      }
      if (!res.ok) {
        showError('キーの発行に失敗しました（HTTP ' + res.status + '）。しばらく待ってから再度お試しください。');
        return;
      }

      var data = await res.json();
      if (!data || typeof data.api_key !== 'string' || !data.api_key) {
        showError('キーの発行に失敗しました（応答が不正です）。しばらく待ってから再度お試しください。');
        return;
      }

      // 生キーが表示されるのはここだけ。ページを再読み込みすると二度と表示されない
      if (valueEl) valueEl.textContent = data.api_key;
      if (resultBox) resultBox.hidden = false;
    } catch (e) {
      showError('通信エラーが発生しました。ネットワークを確認して再度お試しください。');
    } finally {
      requesting = false;
      if (issueBtn) issueBtn.disabled = false;
    }
  }

  // 押したままマウスを載せていても分かるよう、色だけでなく文言とアイコンも変える
  function setCopied(on) {
    var icon = copyBtn.querySelector('i');
    var label = document.getElementById('api-key-copy-label');
    var status = document.getElementById('api-key-copy-status');
    copyBtn.classList.toggle('copied', on);
    if (icon) icon.className = on ? 'fa-solid fa-check' : 'fa-regular fa-clipboard';
    if (label) label.textContent = on ? 'コピーしました' : 'コピー';
    if (status) status.textContent = on ? 'APIキーをコピーしました' : '';
  }

  function onCopyClick() {
    if (!valueEl || !copyBtn) return;
    var text = valueEl.textContent || '';
    if (!text) return;
    copyToClipboard(text);
    setCopied(true);
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(function () { setCopied(false); }, 1800);
  }

  if (issueBtn) issueBtn.addEventListener('click', issueKey);
  if (copyBtn) copyBtn.addEventListener('click', onCopyClick);
})();
