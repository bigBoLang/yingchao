import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // 网页版需要浏览器直接调夸克 TV 接口，签名密钥在构建时内联。
  // 只读取本地 .env，不会上传；没有密钥时 TV 线路会提示未配置。
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [react()],
    define: {
      __QUARK_TV_SIGN_KEY__: JSON.stringify(env.QUARK_TV_SIGN_KEY || ''),
    },
    server: {
      host: true,
      port: 5173,
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:8787',
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
    },
  };
});
