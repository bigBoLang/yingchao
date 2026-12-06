import type { CloudType } from './types.js';

/**
 * 网盘播放能力。
 *
 * - direct：分享链接无需登录即可解析出视频直链，觅影内直接播放。
 * - login：需要在觅影里先登录/配置账号（Cookie、扫码），否则只能复制链接。
 * - none：暂不支持在觅影内播放，只能在对应网盘客户端打开。
 */
export type PlaybackMode = 'direct' | 'login' | 'none';

export interface CloudCapability {
  cloudType: CloudType;
  label: string;
  mode: PlaybackMode;
  playable: boolean;
  requiresLogin: boolean;
  note: string;
}

const CAPABILITIES: CloudCapability[] = [
  {
    cloudType: 'mobile',
    label: '移动云盘',
    mode: 'direct',
    playable: true,
    requiresLogin: false,
    note: '公开分享可直接解析视频目录并播放，无需登录。',
  },
  {
    cloudType: 'quark',
    label: '夸克网盘',
    mode: 'login',
    playable: true,
    requiresLogin: true,
    note: '需在设置中配置夸克 Cookie 或扫码登录后转存播放。',
  },
  {
    cloudType: 'other',
    label: '视频直链',
    mode: 'direct',
    playable: true,
    requiresLogin: false,
    note: 'mp4 / m3u8 等直链可直接播放。',
  },
  {
    cloudType: 'baidu',
    label: '百度网盘',
    mode: 'none',
    playable: false,
    requiresLogin: true,
    note: '暂不支持在觅影内播放，请复制链接到百度网盘 App。',
  },
  {
    cloudType: 'aliyun',
    label: '阿里云盘',
    mode: 'none',
    playable: false,
    requiresLogin: true,
    note: '暂不支持在觅影内播放，请复制链接到阿里云盘 App。',
  },
  {
    cloudType: 'uc',
    label: 'UC 网盘',
    mode: 'none',
    playable: false,
    requiresLogin: true,
    note: '暂不支持在觅影内播放，请复制链接到 UC 网盘 App。',
  },
  {
    cloudType: 'xunlei',
    label: '迅雷云盘',
    mode: 'none',
    playable: false,
    requiresLogin: true,
    note: '暂不支持在觅影内播放，请复制链接到迅雷 App。',
  },
  {
    cloudType: '123',
    label: '123 云盘',
    mode: 'none',
    playable: false,
    requiresLogin: false,
    note: '暂未接入播放，可先复制链接到 123 云盘打开。',
  },
  {
    cloudType: '115',
    label: '115 网盘',
    mode: 'none',
    playable: false,
    requiresLogin: true,
    note: '暂不支持在觅影内播放，请复制链接到 115 App。',
  },
  {
    cloudType: 'tianyi',
    label: '天翼云盘',
    mode: 'none',
    playable: false,
    requiresLogin: true,
    note: '暂不支持在觅影内播放，请复制链接到天翼云盘 App。',
  },
  {
    cloudType: 'pikpak',
    label: 'PikPak',
    mode: 'none',
    playable: false,
    requiresLogin: true,
    note: '暂不支持在觅影内播放。',
  },
  {
    cloudType: 'guangya',
    label: '光鸭云盘',
    mode: 'none',
    playable: false,
    requiresLogin: true,
    note: '暂不支持在觅影内播放。',
  },
  {
    cloudType: 'magnet',
    label: '磁力链接',
    mode: 'none',
    playable: false,
    requiresLogin: false,
    note: '磁力链接需要下载后才能播放，可在外部播放器中打开。',
  },
  {
    cloudType: 'ed2k',
    label: '电驴链接',
    mode: 'none',
    playable: false,
    requiresLogin: false,
    note: '电驴链接需要下载后才能播放。',
  },
];

const BY_CLOUD = new Map<CloudType, CloudCapability>(
  CAPABILITIES.map((item) => [item.cloudType, item]),
);

export const CLOUD_CAPABILITIES = CAPABILITIES;

/** 可以在觅影里播放的网盘类型（含需要登录的）。 */
export const PLAYABLE_CLOUD_TYPES: CloudType[] = CAPABILITIES.filter(
  (item) => item.playable,
).map((item) => item.cloudType);

/** 无需登录即可播放的网盘类型。 */
export const PLAYABLE_WITHOUT_LOGIN: CloudType[] = CAPABILITIES.filter(
  (item) => item.playable && !item.requiresLogin,
).map((item) => item.cloudType);

export function getCloudCapability(cloudType: string): CloudCapability | null {
  return BY_CLOUD.get(cloudType as CloudType) || null;
}

export function isCloudPlayable(cloudType: string): boolean {
  return Boolean(getCloudCapability(cloudType)?.playable);
}

/** 把渠道里配置的云盘类型转换成能力描述，用于设置页标注。 */
export function describePlayableTypes(cloudTypes: unknown): CloudCapability[] {
  if (!Array.isArray(cloudTypes)) return [];
  return cloudTypes
    .map((value) => getCloudCapability(String(value)))
    .filter((item): item is CloudCapability => Boolean(item));
}
