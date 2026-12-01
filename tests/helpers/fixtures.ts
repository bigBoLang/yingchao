import type { Channel, ChannelSearchResult, NormalizedLink } from '../../server/types.js';

/** 构造一个测试渠道，字段和数据库里读出来的保持一致。 */
export function makeChannel(partial: Partial<Channel> & { id: string }): Channel {
  return {
    name: partial.id,
    type: 'pansou',
    baseUrl: '',
    enabled: true,
    priority: 10,
    config: {},
    lastOkAt: null,
    lastError: null,
    createdAt: 0,
    updatedAt: 0,
    ...partial,
  };
}

export function makeLink(
  partial: Partial<NormalizedLink> & { url: string },
): NormalizedLink {
  return {
    title: '',
    password: '',
    cloudType: 'quark',
    note: '',
    datetime: '',
    channelId: 'ch1',
    channelName: '渠道 1',
    ...partial,
  };
}

export function makeResult(
  channel: Channel,
  links: NormalizedLink[],
): ChannelSearchResult {
  return { channel, links, ms: 1, linkCount: links.length };
}
