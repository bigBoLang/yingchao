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
    cloudType: 'quark',
    label: '夸克网盘',
    mode: 'login',
    playable: true,
    requiresLogin: true,
    note: '需在设置中配置夸克 Cookie 或扫码登录后转存播放。',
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
