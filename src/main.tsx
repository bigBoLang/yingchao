import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import './styles.css';

/**
 * APK / 新设备首次打开时，从后端拉取打包时内置的夸克 PC/TV 登录态，
 * 只在本地没有时写入 localStorage，之后仍可正常扫码换号。
 */
async function bootstrapQuarkCredentials(): Promise<void> {
  try {
    const response = await fetch('/api/bootstrap/quark');
    if (!response.ok) return;
    const data = (await response.json()) as {
      pc?: unknown;
      tv?: unknown;
    };
    const pairs: Array<[string, unknown]> = [
      ['miyin.quark.pc.v1', data.pc],
      ['miyin.quark.tv.v1', data.tv],
    ];
    for (const [key, value] of pairs) {
      if (!value) continue;
      if (localStorage.getItem(key) == null) {
        localStorage.setItem(key, JSON.stringify(value));
      }
    }
  } catch {
    // 后端不可达时忽略，页面照常打开
  }
}

const root = ReactDOM.createRoot(document.getElementById('root')!);

void bootstrapQuarkCredentials().finally(() => {
  root.render(
    <React.StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </React.StrictMode>,
  );
});
