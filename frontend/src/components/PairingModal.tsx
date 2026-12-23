import { ChangeEvent, FormEvent, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { PairedDevice, PairingStartResponse } from '../types/protocol';

export type PairingMode = 'scan' | 'host' | 'claim';

export interface ClaimResult {
  device?: PairedDevice;
  token?: string;
  baseUrl?: string;
}

interface PairingModalProps {
  initialMode: PairingMode;
  initialCode?: string;
  onClose: () => void;
  onStartPairing: () => Promise<PairingStartResponse>;
  onClaimPairing: (code: string, name: string, platform: string, overrideBaseUrl?: string) => Promise<ClaimResult | unknown>;
  onToast: (msg: string) => void;
}

export function parsePairingQR(raw: string): { code: string; host?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Match JSON payload: {"code":"XXX-YYY","host":"http://..."}
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as { code?: string; pair?: string; host?: string };
      const code = (obj.code || obj.pair || '').trim().toUpperCase();
      if (code) {
        return { code, host: typeof obj.host === 'string' && obj.host ? obj.host : undefined };
      }
    } catch {
      // fall through
    }
  }

  // Match any URL-like scheme (http://, https://, file://, codexremote://)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const normalized = trimmed.replace(/^(codexremote|file):\/\//i, 'http://');
      const u = new URL(normalized);
      const code = u.searchParams.get('pair') || u.searchParams.get('code') || '';
      const explicitHost = u.searchParams.get('host') || '';
      const inferredHost =
        explicitHost ||
        (trimmed.startsWith('http') &&
        u.hostname &&
        u.hostname !== 'localhost' &&
        u.hostname !== '127.0.0.1'
          ? u.origin
          : undefined);
      if (code.trim()) {
        return { code: code.trim().toUpperCase(), host: inferredHost };
      }
    } catch {
      // fall through to regex
    }
  }

  // Regex fallback for query params inside arbitrary strings (e.g. malformed file:/// paths)
  const pairMatch = trimmed.match(/[?&](?:pair|code)=([A-Za-z0-9-]{6,7})/i);
  if (pairMatch) {
    const hostMatch = trimmed.match(/[?&]host=([^&\s]+)/i);
    return {
      code: pairMatch[1].toUpperCase(),
      host: hostMatch ? decodeURIComponent(hostMatch[1]) : undefined,
    };
  }

  // Match plain 6-char pairing code (with or without dash)
  const plain = trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (plain.length === 6) {
    return { code: `${plain.slice(0, 3)}-${plain.slice(3)}` };
  }
  return null;
}

function guessDeviceInfo(): { name: string; platform: string } {
  const nativeName = (
    window as unknown as { AndroidDeviceInfo?: { getDeviceName?: () => string } }
  ).AndroidDeviceInfo?.getDeviceName?.()?.trim();
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) {
    if (nativeName) return { name: nativeName, platform: 'Android' };
    const m = ua.match(/Android\s+[^;)]*;\s*([^;)]+?)(?:\s+Build\/|\))/i);
    const model = m?.[1]?.trim();
    if (model && model !== 'K' && model.toLowerCase() !== 'wv') {
      return { name: model, platform: 'Android' };
    }
    return { name: 'Android 手机', platform: 'Android' };
  }
  if (/iPhone/i.test(ua)) return { name: 'iPhone', platform: 'iOS' };
  if (/iPad/i.test(ua)) return { name: 'iPad', platform: 'iPadOS' };
  if (/Macintosh/i.test(ua)) return { name: 'Mac', platform: 'macOS' };
  return { name: '我的设备', platform: 'Web' };
}

export function PairingModal({
  initialMode,
  initialCode = '',
  onClose,
  onStartPairing,
  onClaimPairing,
  onToast,
}: PairingModalProps) {
  const [mode, setMode] = useState<PairingMode>(initialMode);
  const [challenge, setChallenge] = useState<PairingStartResponse | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [pairUrl, setPairUrl] = useState<string>('');
  const [loadingHost, setLoadingHost] = useState(false);

  const guessed = guessDeviceInfo();
  const [codeInput, setCodeInput] = useState(initialCode);
  const [hostInput, setHostInput] = useState('');
  const [deviceName, setDeviceName] = useState(guessed.name);
  const deviceNameRef = useRef(guessed.name);
  deviceNameRef.current = deviceName;

  useEffect(() => {
    if (guessed.platform !== 'Android' || guessed.name !== 'Android 手机') return;
    const uaData = (navigator as unknown as {
      userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string }> };
    }).userAgentData;
    if (!uaData?.getHighEntropyValues) return;
    uaData
      .getHighEntropyValues(['model'])
      .then((v) => {
        const m = v.model?.trim();
        if (m) setDeviceName((cur) => (cur === 'Android 手机' ? m : cur));
      })
      .catch(() => {});
  }, [guessed.name, guessed.platform]);
  const [claiming, setClaiming] = useState(false);
  const [claimedInfo, setClaimedInfo] = useState<{ name: string; host: string; tokenPrefix: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const claimingLockRef = useRef(false);

  // Camera scanner refs & state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imgInputRef = useRef<HTMLInputElement | null>(null);
  const [cameraStatus, setCameraStatus] = useState<'starting' | 'active' | 'error'>('starting');
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>('');
  const [cameraRefreshTick, setCameraRefreshTick] = useState(0);

  const isIPhoneCamera = (label: string) => /iphone|continuity|连续互通/i.test(label);
  const iphoneCamera = videoDevices.find((d) => isIPhoneCamera(d.label));

  const refreshVideoDevices = async (activeStream?: MediaStream | null) => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const cams = all.filter((d) => d.kind === 'videoinput');
      setVideoDevices(cams);
      if (!selectedCameraId && activeStream) {
        const currentId = activeStream.getVideoTracks()[0]?.getSettings?.().deviceId;
        if (currentId) setSelectedCameraId(currentId);
      }
    } catch {
      // ignore
    }
  };

  const generateCode = async () => {
    setLoadingHost(true);
    setErrorMsg(null);
    try {
      const res = await onStartPairing();
      setChallenge(res);
      const preferredHost = res.endpoints[0] || '';
      // Keep QR payload short & dense-free for instant camera focus on mobile
      const qrPayload = preferredHost
        ? `codexremote://pair?code=${encodeURIComponent(res.code)}&host=${encodeURIComponent(preferredHost)}`
        : `codexremote://pair?code=${encodeURIComponent(res.code)}`;
      const copyUrl =
        window.location.protocol === 'http:' || window.location.protocol === 'https:'
          ? `${window.location.origin}/?pair=${encodeURIComponent(res.code)}`
          : qrPayload;
      setPairUrl(copyUrl);
      const dataUrl = await QRCode.toDataURL(qrPayload, { width: 220, margin: 2, errorCorrectionLevel: 'M' });
      setQrDataUrl(dataUrl);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '生成配对码失败');
    } finally {
      setLoadingHost(false);
    }
  };

  useEffect(() => {
    if (mode === 'host' && !challenge) {
      void generateCode();
    }
  }, [mode]);

  const handleDecodedQR = async (rawText: string) => {
    if (claimingLockRef.current) return;
    const parsed = parsePairingQR(rawText);
    if (!parsed) {
      setErrorMsg(`无法识别的二维码内容：${rawText.slice(0, 48)}`);
      return;
    }
    claimingLockRef.current = true;
    setCodeInput(parsed.code);
    if (parsed.host) setHostInput(parsed.host);
    setClaiming(true);
    setErrorMsg(null);
    try {
      const targetName = deviceNameRef.current.trim() || guessed.name;
      const res = (await onClaimPairing(parsed.code, targetName, guessed.platform, parsed.host)) as ClaimResult | undefined;
      setClaimedInfo({
        name: res?.device?.name || targetName,
        host: res?.baseUrl || parsed.host || '当前宿主机',
        tokenPrefix: res?.device?.tokenPrefix || '',
      });
    } catch (err) {
      claimingLockRef.current = false;
      setErrorMsg(err instanceof Error ? err.message : '配对失败，请重试');
      setMode('claim');
    } finally {
      setClaiming(false);
    }
  };

  // Live camera QR scanning (supports Mac FaceTime, USB, and iPhone Continuity Camera)
  useEffect(() => {
    if (mode !== 'scan') return;
    let cancelled = false;
    let stream: MediaStream | null = null;
    let rafId = 0;

    const stopCamera = () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (stream) {
        for (const t of stream.getTracks()) t.stop();
        stream = null;
      }
    };

    const handleDeviceChange = () => {
      if (!cancelled) void refreshVideoDevices(stream);
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', handleDeviceChange);

    const startCamera = async () => {
      setCameraStatus('starting');
      setErrorMsg(null);
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraStatus('error');
        setErrorMsg('当前环境不支持直接调用摄像头，请点击下方「从相册选择二维码」或切换「输入配对码」。');
        return;
      }
      try {
        const videoConstraints: MediaTrackConstraints = selectedCameraId
          ? { deviceId: { exact: selectedCameraId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } };
        stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: false,
        });
        if (cancelled) {
          stopCamera();
          return;
        }
        await refreshVideoDevices(stream);
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();
        setCameraStatus('active');

        const NativeDetector = (window as unknown as {
          BarcodeDetector?: new (opts: { formats: string[] }) => {
            detect: (src: HTMLVideoElement) => Promise<Array<{ rawValue?: string }>>;
          };
        }).BarcodeDetector;
        const detector = NativeDetector ? new NativeDetector({ formats: ['qr_code'] }) : null;

        let busyDetect = false;
        const scanFrame = () => {
          if (cancelled) return;
          const v = videoRef.current;
          const c = canvasRef.current;
          if (v && v.readyState >= 2 && v.videoWidth > 0 && !busyDetect) {
            if (detector) {
              busyDetect = true;
              detector
                .detect(v)
                .then((codes) => {
                  busyDetect = false;
                  const val = codes.find((x) => x.rawValue)?.rawValue;
                  if (val && !cancelled) {
                    stopCamera();
                    void handleDecodedQR(val);
                  }
                })
                .catch(() => {
                  busyDetect = false;
                });
            }
            if (c) {
              const scale = Math.min(1, 640 / v.videoWidth);
              c.width = Math.round(v.videoWidth * scale);
              c.height = Math.round(v.videoHeight * scale);
              const ctx = c.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                ctx.drawImage(v, 0, 0, c.width, c.height);
                const imgData = ctx.getImageData(0, 0, c.width, c.height);
                const decoded = jsQR(imgData.data, imgData.width, imgData.height, {
                  inversionAttempts: 'attemptBoth',
                });
                if (decoded?.data) {
                  stopCamera();
                  void handleDecodedQR(decoded.data);
                  return;
                }
              }
            }
          }
          rafId = requestAnimationFrame(scanFrame);
        };
        rafId = requestAnimationFrame(scanFrame);
      } catch (err) {
        if (!cancelled) {
          setCameraStatus('error');
          setErrorMsg(
            err instanceof Error
              ? `无法打开摄像头（${err.message}），请授予相机权限或从相册选择二维码。`
              : '无法打开摄像头，请授予相机权限。',
          );
        }
      }
    };

    void startCamera();
    return () => {
      cancelled = true;
      navigator.mediaDevices?.removeEventListener?.('devicechange', handleDeviceChange);
      stopCamera();
    };
  }, [mode, selectedCameraId, cameraRefreshTick]);

  const handleDecodeFromImage = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = jsQR(imgData.data, imgData.width, imgData.height);
      if (decoded?.data) {
        void handleDecodedQR(decoded.data);
      } else {
        setErrorMsg('未在图片中识别到有效二维码');
      }
    };
    img.src = url;
  };

  const handleClaim = async (e: FormEvent) => {
    e.preventDefault();
    if (!codeInput.trim() || claiming || claimingLockRef.current) return;
    claimingLockRef.current = true;
    setClaiming(true);
    setErrorMsg(null);
    try {
      const targetName = deviceName.trim() || guessed.name;
      const res = (await onClaimPairing(
        codeInput.trim(),
        targetName,
        guessed.platform,
        hostInput.trim() || undefined,
      )) as ClaimResult | undefined;
      setClaimedInfo({
        name: res?.device?.name || targetName,
        host: res?.baseUrl || hostInput.trim() || '当前宿主机',
        tokenPrefix: res?.device?.tokenPrefix || '',
      });
    } catch (err) {
      claimingLockRef.current = false;
      setErrorMsg(err instanceof Error ? err.message : '配对码无效或已过期');
    } finally {
      setClaiming(false);
    }
  };

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 420 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <b style={{ fontSize: 16 }}>设备绑定与配对</b>
          <button type="button" className="btn-text" style={{ padding: '4px 8px' }} onClick={onClose}>
            ×
          </button>
        </div>

        {claimedInfo ? (
          <div style={{ textAlign: 'center', padding: '18px 4px 6px' }}>
            <div
              style={{
                width: 52,
                height: 52,
                borderRadius: 999,
                background: 'rgba(46, 139, 87, 0.12)',
                color: 'var(--green)',
                display: 'inline-grid',
                placeItems: 'center',
                fontSize: 26,
                fontWeight: 700,
                marginBottom: 12,
              }}
            >
              ✓
            </div>
            <div style={{ fontSize: 17, fontWeight: 700, marginBottom: 6 }}>绑定成功</div>
            <div style={{ fontSize: 13, color: 'var(--text2)', marginBottom: 4 }}>
              设备：{claimedInfo.name}
            </div>
            <div
              style={{
                fontSize: 12,
                fontFamily: 'var(--font-mono)',
                color: 'var(--text2)',
                background: 'var(--soft)',
                borderRadius: 10,
                padding: '7px 10px',
                margin: '10px 0 18px',
                wordBreak: 'break-all',
              }}
            >
              {claimedInfo.host}
              {claimedInfo.tokenPrefix ? ` · ${claimedInfo.tokenPrefix}` : ''}
            </div>
            <button type="button" className="btn-black" style={{ width: '100%' }} onClick={onClose}>
              完成
            </button>
          </div>
        ) : (
          <>
            <div className="seg-pill" style={{ width: '100%', marginBottom: 14 }}>
          {initialMode === 'host' ? (
            <>
              <button
                type="button"
                style={{ flex: 1 }}
                className={mode === 'host' ? 'active' : ''}
                onClick={() => setMode('host')}
              >
                配对二维码
              </button>
              <button
                type="button"
                style={{ flex: 1 }}
                className={mode === 'scan' ? 'active' : ''}
                onClick={() => setMode('scan')}
              >
                扫码配对
              </button>
              <button
                type="button"
                style={{ flex: 1 }}
                className={mode === 'claim' ? 'active' : ''}
                onClick={() => setMode('claim')}
              >
                输入配对码
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                style={{ flex: 1 }}
                className={mode === 'scan' ? 'active' : ''}
                onClick={() => setMode('scan')}
              >
                扫码配对
              </button>
              <button
                type="button"
                style={{ flex: 1 }}
                className={mode === 'claim' ? 'active' : ''}
                onClick={() => setMode('claim')}
              >
                输入配对码
              </button>
            </>
          )}
        </div>

        {errorMsg && (
          <div className="error-strip" style={{ margin: '0 0 12px' }}>
            <span>{errorMsg}</span>
          </div>
        )}

        {mode === 'scan' && (
          <div>
            {/* Camera source selector (supports Mac FaceTime + iPhone Continuity Camera) */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
              <select
                value={selectedCameraId}
                onChange={(e) => setSelectedCameraId(e.target.value)}
                style={{
                  flex: 1,
                  height: 34,
                  padding: '0 10px',
                  borderRadius: 10,
                  background: 'var(--soft)',
                  border: '1px solid var(--line)',
                  fontSize: 12.5,
                  color: 'var(--text)',
                }}
              >
                {videoDevices.length === 0 ? (
                  <option value="">默认摄像头</option>
                ) : (
                  videoDevices.map((d, idx) => (
                    <option key={d.deviceId || idx} value={d.deviceId}>
                      {isIPhoneCamera(d.label) ? `[iPhone] ${d.label}` : d.label || `摄像头 ${idx + 1}`}
                    </option>
                  ))
                )}
              </select>

              {iphoneCamera && selectedCameraId !== iphoneCamera.deviceId ? (
                <button
                  type="button"
                  className="btn-black"
                  style={{ height: 34, padding: '0 11px', fontSize: 12, borderRadius: 10, flexShrink: 0 }}
                  onClick={() => setSelectedCameraId(iphoneCamera.deviceId)}
                >
                  用 iPhone 拍摄
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-outline"
                  style={{ height: 34, padding: '0 10px', fontSize: 12, borderRadius: 10, flexShrink: 0 }}
                  title="刷新摄像头列表（唤醒 iPhone 连续互通相机后点击）"
                  onClick={() => {
                    void refreshVideoDevices();
                    setCameraRefreshTick((t) => t + 1);
                  }}
                >
                  刷新相机
                </button>
              )}
            </div>

            {guessed.platform === 'macOS' && !iphoneCamera && (
              <div
                style={{
                  fontSize: 11.5,
                  color: 'var(--text2)',
                  background: 'var(--soft)',
                  borderRadius: 10,
                  padding: '7px 10px',
                  marginBottom: 10,
                  lineHeight: 1.45,
                }}
              >
                支持调用 iPhone 摄像头：确保 iPhone 与 Mac 登录同一 Apple ID、开启 Wi-Fi/蓝牙与「连续互通相机」，将 iPhone 靠近 Mac 后点击「刷新相机」即可选择。
              </div>
            )}

            <div
              style={{
                position: 'relative',
                width: '100%',
                aspectRatio: '1 / 1',
                maxHeight: 280,
                borderRadius: 18,
                overflow: 'hidden',
                background: '#111',
                marginBottom: 12,
                display: 'grid',
                placeItems: 'center',
              }}
            >
              <video
                ref={videoRef}
                playsInline
                muted
                style={{ width: '100%', height: '100%', objectFit: 'cover', display: cameraStatus === 'active' ? 'block' : 'none' }}
              />
              <canvas ref={canvasRef} style={{ display: 'none' }} />
              {cameraStatus === 'active' && !claiming && (
                <div
                  style={{
                    position: 'absolute',
                    width: 180,
                    height: 180,
                    border: '2px solid rgba(46, 139, 87, 0.9)',
                    borderRadius: 20,
                    boxShadow: '0 0 0 999px rgba(0,0,0,0.38)',
                    pointerEvents: 'none',
                  }}
                />
              )}
              {claiming && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background: 'rgba(17, 17, 16, 0.72)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 10,
                    color: '#fff',
                    padding: 16,
                    textAlign: 'center',
                  }}
                >
                  <span className="spinner" style={{ width: 22, height: 22, borderColor: 'rgba(255,255,255,0.28)', borderTopColor: '#fff' }} />
                  <span style={{ fontSize: 13.5, fontWeight: 600 }}>
                    已识别配对码 {codeInput}，正在绑定…
                  </span>
                </div>
              )}
              {cameraStatus === 'starting' && (
                <span style={{ color: '#ddd', fontSize: 13 }}>正在启动后置摄像头…</span>
              )}
              {cameraStatus === 'error' && (
                <span style={{ color: '#aaa', fontSize: 12.5, padding: 16, textAlign: 'center' }}>
                  摄像头未就绪，可使用下方相册识别或手动输入配对码
                </span>
              )}
            </div>

            <div style={{ fontSize: 12, color: 'var(--text2)', textAlign: 'center', marginBottom: 12 }}>
              将摄像头对准电脑端「绑定手机」生成的二维码，识别后自动完成绑定
            </div>

            <input
              ref={imgInputRef}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={handleDecodeFromImage}
            />
            <button
              type="button"
              className="btn-outline"
              style={{ width: '100%' }}
              disabled={claiming}
              onClick={() => imgInputRef.current?.click()}
            >
              从相册选择二维码图片
            </button>
          </div>
        )}

        {mode === 'host' && (
          <div style={{ textAlign: 'center' }}>
            {loadingHost ? (
              <div style={{ padding: '40px 0', color: 'var(--text2)', fontSize: 13 }}>正在生成安全配对码…</div>
            ) : challenge ? (
              <>
                {qrDataUrl && (
                  <div
                    style={{
                      display: 'inline-block',
                      padding: 10,
                      background: '#fff',
                      borderRadius: 18,
                      border: '1px solid var(--line)',
                      marginBottom: 10,
                    }}
                  >
                    <img src={qrDataUrl} alt="Pairing QR" style={{ width: 188, height: 188, display: 'block' }} />
                  </div>
                )}
                <div
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 24,
                    fontWeight: 700,
                    letterSpacing: '0.1em',
                    marginBottom: 4,
                  }}
                >
                  {challenge.code}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 12 }}>
                  5 分钟内有效 · 仅限使用一次 · 宿主机 {challenge.hostName}
                </div>
                {challenge.endpoints.length > 0 && (
                  <div
                    style={{
                      fontSize: 11,
                      fontFamily: 'var(--font-mono)',
                      color: 'var(--text2)',
                      background: 'var(--soft)',
                      borderRadius: 10,
                      padding: '6px 10px',
                      marginBottom: 12,
                      wordBreak: 'break-all',
                    }}
                  >
                    {challenge.endpoints.join(' · ')}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-outline"
                    style={{ flex: 1 }}
                    onClick={() => {
                      void navigator.clipboard?.writeText(pairUrl);
                      onToast('已复制配对链接');
                    }}
                  >
                    复制链接
                  </button>
                  <button type="button" className="btn-black" style={{ flex: 1 }} onClick={() => void generateCode()}>
                    重新生成
                  </button>
                </div>
              </>
            ) : null}
          </div>
        )}

        {mode === 'claim' && (
          <form onSubmit={handleClaim}>
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 12, color: 'var(--text2)' }}>6 位一次性配对码</div>
              <input
                className="field-input"
                autoFocus
                style={{ fontSize: 18, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase' }}
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value)}
                placeholder="例如：K7X-92M"
              />
            </div>
            <div style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 12, color: 'var(--text2)' }}>本设备名称</div>
              <input
                className="field-input"
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                placeholder="例如：我的 Galaxy S23"
              />
            </div>
            <button type="submit" className="btn-black" style={{ width: '100%' }} disabled={claiming || !codeInput.trim()}>
              {claiming ? '正在绑定…' : '立即绑定此设备'}
            </button>
          </form>
        )}
          </>
        )}
      </div>
    </div>
  );
}
