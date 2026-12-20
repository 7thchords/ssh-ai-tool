export type Theme = 'dark' | 'light';

declare global {
  interface Window {
    sshAITheme?: {
      get(): Theme | null;
      set(theme: Theme): boolean;
    };
  }
}

export function readTheme(): Theme {
  try {
    const theme = window.sshAITheme ? window.sshAITheme.get() : localStorage.getItem('ssh-ai-theme');
    return theme === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function saveTheme(theme: Theme): void {
  if (window.sshAITheme) {
    if (!window.sshAITheme.set(theme)) throw new Error('主题设置保存失败，请重试');
  } else {
    localStorage.setItem('ssh-ai-theme', theme);
  }
}
