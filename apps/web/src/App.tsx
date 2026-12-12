import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { usePath } from './router';
import { INSTALL_PATH, InstallScreen, LOGIN_PATH, LoginScreen, RECOVER_PATH, RecoverScreen } from './auth/screens';
import { isLang, LANG_KEY, t, type Lang } from './auth/i18n';

function initialLang(): Lang {
  const saved = window.localStorage.getItem(LANG_KEY);
  return isLang(saved) ? saved : 'uk';
}

/** Экраны интерфейса по адресу. Экраны входа — карточка 1.3; главный экран и разделы — карточка 1.5. */
export function App(): ReactNode {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const path = usePath();

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = t(lang, 'appName');
  }, [lang]);

  const setLang = useCallback((l: Lang) => {
    window.localStorage.setItem(LANG_KEY, l);
    setLangState(l);
  }, []);

  switch (path) {
    case LOGIN_PATH:
      return <LoginScreen lang={lang} setLang={setLang} />;
    case RECOVER_PATH:
      return <RecoverScreen lang={lang} />;
    case INSTALL_PATH:
      return <InstallScreen lang={lang} />;
  }
  return null;
}
