import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  CheckCircle2,
  Info,
  Loader2,
  LogOut,
  MonitorSmartphone,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Tv,
} from 'lucide-react';
import { Modal } from './Modal';
import { useToast } from './Toast';
import {
  getQuarkAccount,
  isPcLoggedIn,
  isTvLoggedIn,
  logoutQuark,
  pollPcLogin,
  pollTvLogin,
  startPcLogin,
  startTvLogin,
  subscribeQuarkAccount,
} from '../lib/quark-client';

type Tab = 'pc' | 'tv';

interface QrState {
  status: 'idle' | 'loading' | 'waiting' | 'error';
  qr?: string;
  error?: string;
}

function formatExpiry(expiresAt: number): string {
  if (!expiresAt) return '';
  const date = new Date(expiresAt);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function QuarkLoginModal({
  open,
  initialTab = 'pc',
  onClose,
}: {
  open: boolean;
  initialTab?: Tab;
  onClose: () => void;
}) {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [account, setAccount] = useState(getQuarkAccount);
  const [pc, setPc] = useState<QrState>({ status: 'idle' });
  const [tv, setTv] = useState<QrState>({ status: 'idle' });
  const [pcAttempt, setPcAttempt] = useState(0);
  const [tvAttempt, setTvAttempt] = useState(0);

  useEffect(() => subscribeQuarkAccount(() => setAccount(getQuarkAccount())), []);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  // PC 授权二维码：官方 Agent OAuth，扫码后在浏览器里确认即可。
  useEffect(() => {
    if (!open || tab !== 'pc' || isPcLoggedIn()) return;
    let cancelled = false;
    let timer: number | undefined;
    const boot = async () => {
      setPc({ status: 'loading' });
      try {
        const started = await startPcLogin();
        const qr = await QRCode.toDataURL(started.authorizePageUrl, {
          width: 232,
          margin: 1,
          color: { dark: '#0f1115ff', light: '#ffffffff' },
        });
        if (cancelled) return;
        setPc({ status: 'waiting', qr });
        const tick = async () => {
          if (cancelled) return;
          try {
            const result = await pollPcLogin(started.pageCode);
            if (cancelled) return;
            if (result.done) {
              setPc({ status: 'idle' });
              toast.push('夸克网盘（PC）登录成功', 'success');
              return;
            }
            timer = window.setTimeout(tick, 2000);
          } catch (error) {
            if (cancelled) return;
            setPc({
              status: 'error',
              error: error instanceof Error ? error.message : '登录状态查询失败',
            });
          }
        };
        timer = window.setTimeout(tick, 1500);
      } catch (error) {
        if (cancelled) return;
        setPc({
          status: 'error',
          error: error instanceof Error ? error.message : '二维码生成失败',
        });
      }
    };
    void boot();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [open, tab, pcAttempt, account.pc?.accessToken, toast]);

  // TV 线路二维码：二维码由夸克 TV 接口直接返回 base64。
  useEffect(() => {
    if (!open || tab !== 'tv' || isTvLoggedIn()) return;
    let cancelled = false;
    let timer: number | undefined;
    const boot = async () => {
      setTv({ status: 'loading' });
      try {
        const started = await startTvLogin();
        if (cancelled) return;
        setTv({ status: 'waiting', qr: started.qrData });
        const tick = async () => {
          if (cancelled) return;
          try {
            const result = await pollTvLogin(started.queryToken, started.deviceId);
            if (cancelled) return;
            if (result.done) {
              setTv({ status: 'idle' });
              toast.push('夸克 TV 登录成功，可以播放压缩画质了', 'success');
              return;
            }
            timer = window.setTimeout(tick, 2000);
          } catch (error) {
            if (cancelled) return;
            setTv({
              status: 'error',
              error: error instanceof Error ? error.message : '登录状态查询失败',
            });
          }
        };
        timer = window.setTimeout(tick, 1500);
      } catch (error) {
        if (cancelled) return;
        setTv({
          status: 'error',
          error: error instanceof Error ? error.message : '二维码生成失败',
        });
      }
    };
    void boot();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [open, tab, tvAttempt, account.tv?.accessToken, toast]);

  if (!open) return null;

  const pcLogged = Boolean(account.pc);
  const tvLogged = Boolean(account.tv);

  const logout = (kind: Tab) => {
    logoutQuark(kind);
    toast.push(kind === 'pc' ? '已退出夸克网盘' : '已退出夸克 TV', 'success');
    if (kind === 'pc') setPcAttempt((value) => value + 1);
    else setTvAttempt((value) => value + 1);
  };

  return (
    <Modal
      title="登录夸克账号"
      subtitle="扫码后视频会自动转存到你自己的夸克网盘，再在页面里直接播放"
      onClose={onClose}
    >
      <div className="quark-login">
        <div className="quark-tabs">
          <button
            type="button"
            className={tab === 'pc' ? 'active' : ''}
            onClick={() => setTab('pc')}
          >
            <MonitorSmartphone size={16} />
            夸克网盘（转存）
            {pcLogged ? <CheckCircle2 size={14} className="quark-tab-ok" /> : null}
          </button>
          <button
            type="button"
            className={tab === 'tv' ? 'active' : ''}
            onClick={() => setTab('tv')}
          >
            <Tv size={16} />
            夸克 TV（播放）
            {tvLogged ? <CheckCircle2 size={14} className="quark-tab-ok" /> : null}
          </button>
        </div>

        <p className="quark-hint quark-hint-warn">
          <Info size={14} />
          PC 和 TV 请用同一个夸克账号扫码；TV 账号需要能看到转存后的文件。
        </p>

        {tab === 'pc' ? (
          <div className="quark-pane">
            {pcLogged ? (
              <div className="quark-account">
                <CheckCircle2 size={26} className="quark-ok" />
                <div>
                  <strong>夸克网盘已登录</strong>
                  <p>
                    打开资源时会自动转存到「我的网盘」，之后才能播放。
                    {account.pc?.expiresAt
                      ? ` 当前登录约有效至 ${formatExpiry(account.pc.expiresAt)}。`
                      : ''}
                  </p>
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => logout('pc')}>
                  <LogOut size={15} />
                  退出
                </button>
              </div>
            ) : (
              <QrPanel
                state={pc}
                caption="用夸克 App 扫描左侧二维码，确认授权后本页会自动登录。"
                onRetry={() => setPcAttempt((value) => value + 1)}
              />
            )}
            <p className="quark-hint">
              <ShieldCheck size={14} />
              登录凭证只保存在本机浏览器，服务端不会保存你的夸克账号。
            </p>
          </div>
        ) : (
          <div className="quark-pane">
            {tvLogged ? (
              <div className="quark-account">
                <CheckCircle2 size={26} className="quark-ok" />
                <div>
                  <strong>夸克 TV 已登录</strong>
                  <p>
                    播放时优先使用夸克 TV 的压缩转码流，起播更快、更省流量。
                    {account.tv?.expiresAt
                      ? ` 当前登录约有效至 ${formatExpiry(account.tv.expiresAt)}。`
                      : ''}
                  </p>
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => logout('tv')}>
                  <LogOut size={15} />
                  退出
                </button>
              </div>
            ) : (
              <QrPanel
                state={tv}
                caption="用夸克 App 扫描左侧二维码，登录后即可切换流畅 / 高清 / 4K 画质。"
                onRetry={() => setTvAttempt((value) => value + 1)}
              />
            )}
            <p className="quark-hint">
              <ShieldCheck size={14} />
              TV 登录同样只存在浏览器本地；换设备需要重新扫码。
            </p>
          </div>
        )}
      </div>
    </Modal>
  );
}

function QrPanel({
  state,
  caption,
  onRetry,
}: {
  state: QrState;
  caption: string;
  onRetry: () => void;
}) {
  if (state.status === 'loading' || state.status === 'idle') {
    return (
      <div className="quark-qr quark-qr-loading">
        <Loader2 size={30} className="spin" />
        <span>正在获取二维码…</span>
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="quark-qr quark-qr-loading">
        <QrCode size={30} />
        <span>{state.error}</span>
        <button type="button" className="btn btn-primary btn-sm" onClick={onRetry}>
          <RefreshCw size={15} />
          重新获取
        </button>
      </div>
    );
  }
  return (
    <div className="quark-qr-row">
      {state.qr ? <img className="quark-qr" src={state.qr} alt="夸克登录二维码" /> : null}
      <div className="quark-qr-caption">
        <strong>用夸克 App 扫码</strong>
        <p>{caption}</p>
        <span className="quark-qr-poll">
          <Loader2 size={13} className="spin" />
          等待扫码确认…
        </span>
      </div>
    </div>
  );
}
