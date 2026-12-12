(function () {
  const TOKEN_KEY = 'soprunner_session_token';
  let memoryToken = '';

  function getToken() {
    try {
      return sessionStorage.getItem(TOKEN_KEY) || memoryToken || '';
    } catch {
      return memoryToken || '';
    }
  }

  function setToken(token) {
    memoryToken = typeof token === 'string' ? token : '';
    try {
      if (memoryToken) {
        sessionStorage.setItem(TOKEN_KEY, memoryToken);
      } else {
        sessionStorage.removeItem(TOKEN_KEY);
      }
    } catch {
      // sessionStorage may be unavailable in strict environments
    }
  }

  window.sopAuth = {
    getToken,
    setToken,
    clearToken: () => setToken(''),
  };

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const rawUrl = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input));
    let sameOriginApi = false;
    let pathname = '';
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      sameOriginApi = parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/');
      pathname = parsed.pathname;
    } catch {
      sameOriginApi = false;
    }

    if (!sameOriginApi) {
      return nativeFetch(input, init);
    }

    const token = getToken();
    const nextInit = init ? { ...init } : {};
    if (!nextInit.credentials) {
      nextInit.credentials = 'same-origin';
    }
    if (token) {
      const headers = new Headers(nextInit.headers || (input instanceof Request ? input.headers : undefined));
      if (!headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
      }
      nextInit.headers = headers;
    }

    const response = await nativeFetch(input, nextInit);

    if (pathname === '/api/auth/logout') {
      setToken('');
    } else if (pathname === '/api/auth/login' || pathname === '/api/auth/setup') {
      if (response.ok) {
        try {
          const data = await response.clone().json();
          if (data && typeof data.session_token === 'string' && data.session_token) {
            setToken(data.session_token);
          }
        } catch {
          // ignore
        }
      }
    } else if (pathname === '/api/auth/session' && response.ok) {
      try {
        const data = await response.clone().json();
        if (data && data.authenticated === false) {
          setToken('');
        }
      } catch {
        // ignore
      }
    }

    return response;
  };
})();
