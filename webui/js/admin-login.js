/* admin-login.js — admin/login.html から外部化（CSP script-src 'self' 対応） */
        // ---- WebAuthn 補助 (base64url <-> ArrayBuffer) ----
        function b64uToBuf(s) {
            s = s.replace(/-/g, '+').replace(/_/g, '/');
            while (s.length % 4) s += '=';
            const bin = atob(s);
            const buf = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
            return buf;
        }
        function bufToB64u(buf) {
            const bytes = new Uint8Array(buf);
            let bin = '';
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        }
        function decodeOptions(o) {
            if (o.user && o.user.id) o.user.id = b64uToBuf(o.user.id);
            if (o.challenge) o.challenge = b64uToBuf(o.challenge);
            if (o.excludeCredentials) o.excludeCredentials = o.excludeCredentials.map(c => ({ ...c, id: b64uToBuf(c.id) }));
            if (o.allowCredentials) o.allowCredentials = o.allowCredentials.map(c => ({ ...c, id: b64uToBuf(c.id) }));
            return o;
        }
        function encodeAssertion(cred) {
            return {
                id: cred.id,
                rawId: bufToB64u(cred.rawId),
                type: cred.type,
                clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
                response: {
                    authenticatorData: bufToB64u(cred.response.authenticatorData),
                    clientDataJSON: bufToB64u(cred.response.clientDataJSON),
                    signature: bufToB64u(cred.response.signature),
                    userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : null,
                },
            };
        }
        function encodeAttestation(cred) {
            return {
                id: cred.id,
                rawId: bufToB64u(cred.rawId),
                type: cred.type,
                clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
                response: {
                    attestationObject: bufToB64u(cred.response.attestationObject),
                    clientDataJSON: bufToB64u(cred.response.clientDataJSON),
                    transports: cred.response.getTransports ? cred.response.getTransports() : [],
                },
            };
        }

        const ADMIN_HOME = '/admin.html';
        const form = document.getElementById('login-form');
        const usernameInput = document.getElementById('username');
        const passwordInput = document.getElementById('password');
        const btnLogin = document.getElementById('btn-login');
        const btnPasskey = document.getElementById('btn-passkey');
        const passkeyHint = document.getElementById('passkey-hint');
        const errorMessage = document.getElementById('error-message');
        const errorText = document.getElementById('error-text');
        const btnReveal = document.getElementById('btn-reveal');
        const PASSKEY_LABEL = '<i class="fa-solid fa-key"></i> パスキーでログイン';

        // サーバーがHTMLエラーページを返しても落ちないJSON読み取り
        async function readJson(res) {
            const text = await res.text();
            try { return JSON.parse(text); }
            catch (e) { throw new Error('サーバーエラー (HTTP ' + res.status + ')'); }
        }

        // ---- パスワード表示切替 ----
        btnReveal.addEventListener('click', () => {
            const shown = passwordInput.type === 'text';
            passwordInput.type = shown ? 'password' : 'text';
            btnReveal.setAttribute('aria-pressed', String(!shown));
            btnReveal.setAttribute('aria-label', shown ? 'パスワードを表示' : 'パスワードを隠す');
            btnReveal.innerHTML = shown
                ? '<i class="fa-regular fa-eye" aria-hidden="true"></i>'
                : '<i class="fa-regular fa-eye-slash" aria-hidden="true"></i>';
            passwordInput.focus();
            const len = passwordInput.value.length;
            try { passwordInput.setSelectionRange(len, len); } catch (e) { /* 未対応 */ }
        });

        // ---- パスキー登録はこのページでは行わない(admin.html から) ----
        // ---- パスキーログイン ----
        async function passkeyLogin() {
            btnPasskey.disabled = true;
            btnPasskey.textContent = '認証中...';
            errorMessage.classList.remove('show');
            try {
                const begin = await fetch('/api/admin/passkey/login/begin', { method: 'POST', credentials: 'include' });
                const opt = await readJson(begin);
                if (!begin.ok) throw new Error(opt.error || 'パスキーを利用できません');
                const fid = opt._fid;
                delete opt._fid;
                const assertion = await navigator.credentials.get({ publicKey: decodeOptions(opt) });
                const finish = await fetch('/api/admin/passkey/login/finish', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'include',
                    body: JSON.stringify({ _fid: fid, response: encodeAssertion(assertion) }),
                });
                const data = await readJson(finish);
                if (!finish.ok) throw new Error(data.error || 'パスキー認証に失敗しました');
                window.location.href = ADMIN_HOME;
            } catch (error) {
                showError(error.message || String(error));
            } finally {
                btnPasskey.disabled = false;
                btnPasskey.innerHTML = PASSKEY_LABEL;
            }
        }
        btnPasskey.addEventListener('click', passkeyLogin);

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const username = usernameInput.value.trim();
            const password = passwordInput.value;
            if (!username || !password) {
                showError('ユーザー名とパスワードを入力してください');
                return;
            }
            btnLogin.disabled = true;
            btnLogin.textContent = 'ログイン中...';
            errorMessage.classList.remove('show');
            try {
                const response = await fetch('/api/admin/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'include', // HttpOnly Cookie を受け取るために必要
                    body: JSON.stringify({ username, password })
                });
                const data = await response.json();
                if (response.status === 429) {
                    throw new Error('ログイン試行が多すぎます。しばらく待ってから再試行してください。');
                }
                if (!response.ok) {
                    throw new Error(data.error || 'ログインに失敗しました');
                }
                // トークンは HttpOnly Cookie として保存されるため localStorage は使わない
                window.location.href = ADMIN_HOME;
            } catch (error) {
                showError(error.message);
            } finally {
                btnLogin.disabled = false;
                btnLogin.innerHTML = '<i class="fa-solid fa-right-to-bracket"></i> ログイン';
            }
        });

        let errorTimer = null;
        function showError(message) {
            errorText.textContent = message;
            errorMessage.classList.add('show');
            clearTimeout(errorTimer);
            errorTimer = setTimeout(() => { errorMessage.classList.remove('show'); }, 5000);
        }

        // 既にログイン済みの場合は管理画面へ。未ログインならパスキー可否を確認
        (async () => {
            try {
                const response = await fetch('/api/admin/verify', { credentials: 'include' });
                if (response.ok) { window.location.href = ADMIN_HOME; return; }
            } catch (e) { /* 未ログイン */ }
            try {
                if (!window.PublicKeyCredential) return;
                const r = await fetch('/api/admin/passkey/exists', { credentials: 'include' });
                const d = await r.json();
                if (d.count > 0) {
                    btnPasskey.style.display = 'block';
                    passkeyHint.style.display = 'block';
                }
            } catch (e) { /* 非対応 */ }
        })();
    