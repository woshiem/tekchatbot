(function () {
  if (localStorage.getItem('token')) {
    window.location.href = '/chat';
    return;
  }

  window.switchTab = function (tab) {
    const isLogin = tab === 'login';
    document.getElementById('tabLogin').classList.toggle('active', isLogin);
    document.getElementById('tabRegister').classList.toggle('active', !isLogin);
    document.getElementById('loginForm').classList.toggle('hidden', !isLogin);
    document.getElementById('registerForm').classList.toggle('hidden', isLogin);
    document.getElementById('loginError').textContent = '';
    document.getElementById('registerError').textContent = '';
  };

  // /login?tab=register → open the register tab (used by the guest prompt)
  try {
    if (new URLSearchParams(location.search).get('tab') === 'register') switchTab('register');
  } catch (e) {}

  function setLoading(btnId, loading, defaultLabel) {
    const btn = document.getElementById(btnId);
    btn.disabled = loading;
    btn.textContent = loading ? 'Lütfen bekleyin...' : defaultLabel;
  }

  // Deneme hesabı girişi kaldırıldı: /chat artık üyeliksiz gezilebiliyor
  // (salt-okunur vitrin), o yüzden şifre paylaşmaya gerek kalmadı.

  window.handleLogin = async function (e) {
    e.preventDefault();
    const email = document.getElementById('loginEmail').value;
    const password = document.getElementById('loginPassword').value;
    const errorEl = document.getElementById('loginError');
    errorEl.textContent = '';
    setLoading('loginBtn', true, 'Giriş Yap');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Giriş başarısız');
      localStorage.setItem('token', data.token);
      localStorage.setItem('user', JSON.stringify(data.user));
      window.location.href = '/chat';
    } catch (err) {
      errorEl.textContent = err.message;
      setLoading('loginBtn', false, 'Giriş Yap');
    }
  };

  window.handleRegister = async function (e) {
    e.preventDefault();
    const name = document.getElementById('regName').value;
    const email = document.getElementById('regEmail').value;
    const password = document.getElementById('regPassword').value;
    const errorEl = document.getElementById('registerError');
    errorEl.textContent = '';
    setLoading('registerBtn', true, 'Hesap Oluştur');
    try {
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Kayıt başarısız');
      localStorage.setItem('token', data.token);
      localStorage.setItem('user', JSON.stringify(data.user));
      window.location.href = '/chat';
    } catch (err) {
      errorEl.textContent = err.message;
      setLoading('registerBtn', false, 'Hesap Oluştur');
    }
  };
})();
