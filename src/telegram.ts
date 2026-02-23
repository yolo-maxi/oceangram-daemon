import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { NewMessage, NewMessageEvent } from 'telegram/events';
import { EditedMessage, EditedMessageEvent } from 'telegram/events/EditedMessage';
import { DeletedMessage, DeletedMessageEvent } from 'telegram/events/DeletedMessage';
import { CustomFile } from 'telegram/client/uploads';
import bigInt from 'big-integer';
import { getApiId, getApiHash, loadConfig, saveConfig } from './config';

export interface DialogInfo {
  id: string;
  chatId: string;
  topicId?: number;
  name: string;
  lastMessage: string;
  lastMessageTime: number;
  unreadCount: number;
  isForum: boolean;
  groupName?: string;
  topicName?: string;
  hasPhoto?: boolean;
  type?: 'user' | 'group' | 'supergroup' | 'channel';
}

export interface MessageInfo {
  id: number;
  senderId: string;
  senderName: string;
  text: string;
  timestamp: number;
  isOutgoing: boolean;
  mediaType?: 'photo' | 'video' | 'voice' | 'file' | 'sticker' | 'gif';
  mediaWidth?: number;
  mediaHeight?: number;
  mediaDuration?: number;
  mediaMimeType?: string;
  fileName?: string;
  fileSize?: number;
  replyToId?: number;
  forwardFrom?: string;
  isEdited?: boolean;
  reactions?: { emoji: string; count: number }[];
}

export type TelegramEvent =
  | { type: 'newMessage'; dialogId: string; message: MessageInfo }
  | { type: 'editedMessage'; dialogId: string; message: MessageInfo }
  | { type: 'deletedMessage'; dialogId: string; messageIds: number[] }
  | { type: 'typing'; dialogId: string; userId: string }
  | { type: 'userStatus'; userId: string; online: boolean; lastSeen?: number }
  | { type: 'readHistory'; dialogId: string; maxId: number };

export type EventListener = (event: TelegramEvent) => void;

export class TelegramService {
  private client: TelegramClient | null = null;
  private connected = false;
  private eventListeners: Set<EventListener> = new Set();
  private forumTopicsCache: Map<string, Api.ForumTopic[]> = new Map();
  private messagesCache: Map<string, { ts: number; data: MessageInfo[] }> = new Map();

  isConnected(): boolean { return this.connected; }
  getClient(): TelegramClient | null { return this.client; }

  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  private emit(event: TelegramEvent): void {
    for (const listener of this.eventListeners) {
      try { listener(event); } catch (e) { console.error('Event listener error:', e); }
    }
  }

  async connect(sessionString?: string): Promise<void> {
    if (this.connected) return;

    const apiId = getApiId();
    const apiHash = getApiHash();
    const session = new StringSession(sessionString || loadConfig().session || '');

    this.client = new TelegramClient(session, apiId, apiHash, {
      connectionRetries: 5,
    });

    await this.client.connect();

    if (!await this.client.isUserAuthorized()) {
      throw new Error('NOT_AUTHORIZED');
    }

    this.connected = true;
    this.setupEventHandlers();
  }

  async startLogin(phone: string): Promise<{ phoneCodeHash: string }> {
    const apiId = getApiId();
    const apiHash = getApiHash();

    this.client = new TelegramClient(new StringSession(''), apiId, apiHash, {
      connectionRetries: 5,
    });
    await this.client.connect();

    const result = await this.client.invoke(
      new Api.auth.SendCode({
        phoneNumber: phone,
        apiId,
        apiHash,
        settings: new Api.CodeSettings({}),
      })
    );

    return { phoneCodeHash: (result as any).phoneCodeHash };
  }

  async completeLogin(phone: string, code: string, phoneCodeHash: string): Promise<string> {
    if (!this.client) throw new Error('Call startLogin first');

    try {
      await this.client.invoke(
        new Api.auth.SignIn({
          phoneNumber: phone,
          phoneCodeHash,
          phoneCode: code,
        })
      );
    } catch (err: unknown) {
      if ((err as any)?.errorMessage === 'SESSION_PASSWORD_NEEDED') {
        throw new Error('2FA_REQUIRED');
      }
      throw err;
    }

    const sessionStr = this.client.session.save() as unknown as string;
    const config = loadConfig();
    config.session = sessionStr;
    saveConfig(config);

    this.connected = true;
    this.setupEventHandlers();
    return sessionStr;
  }

  async complete2FA(password: string): Promise<string> {
    if (!this.client) throw new Error('Call startLogin first');

    const passwordInfo = await this.client.invoke(new Api.account.GetPassword());
    const passwordCheck = await (this.client as any)._computePasswordSRPCheck(passwordInfo, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: passwordCheck }));

    const sessionStr = this.client.session.save() as unknown as string;
    const config = loadConfig();
    config.session = sessionStr;
    saveConfig(config);

    this.connected = true;
    this.setupEventHandlers();
    return sessionStr;
  }

  private setupEventHandlers(): void {
    if (!this.client) return;

    this.client.addEventHandler((event: NewMessageEvent) => {
      const msg = event.message;
      if (!msg) return;
      const chatId = msg.chatId?.toString() || (msg as any).peerId?.toString() || '';
      const replyTo = msg.replyTo as any;
      const topicId = replyTo?.forumTopic
        ? (replyTo.replyToTopId || replyTo.replyToMsgId)
        : undefined;
      const dialogId = topicId ? `${chatId}:${topicId}` : chatId;

      this.emit({
        type: 'newMessage',
        dialogId,
        message: this.rawMessageToInfo(msg),
      });
    }, new NewMessage({}));

    this.client.addEventHandler((event: EditedMessageEvent) => {
      const msg = event.message;
      if (!msg) return;
      const chatId = msg.chatId?.toString() || (msg as any).peerId?.toString() || '';
      this.emit({
        type: 'editedMessage',
        dialogId: chatId,
        message: this.rawMessageToInfo(msg),
      });
    }, new EditedMessage({}));

    this.client.addEventHandler((event: DeletedMessageEvent) => {
      const ids = event.deletedIds || [];
      const chatId = (event as any).chatId?.toString() || '';
      this.emit({
        type: 'deletedMessage',
        dialogId: chatId,
        messageIds: ids,
      });
    }, new DeletedMessage({}));
  }

  private rawMessageToInfo(msg: Api.Message): MessageInfo {
    const info: MessageInfo = {
      id: msg.id,
      senderId: msg.senderId?.toString() || '',
      senderName: '',
      text: msg.message || '',
      timestamp: msg.date || 0,
      isOutgoing: msg.out || false,
    };

    if (msg.editDate) info.isEdited = true;

    if (msg.media) {
      const media = msg.media as any;
      const className = media.className || '';
      if (className === 'MessageMediaPhoto') {
        info.mediaType = 'photo';
        // Extract photo dimensions from largest size
        const photo = media.photo;
        if (photo?.sizes) {
          const sizes = photo.sizes as any[];
          const largest = sizes[sizes.length - 1];
          if (largest) {
            if (largest.w) info.mediaWidth = largest.w;
            if (largest.h) info.mediaHeight = largest.h;
          }
        }
      } else if (className === 'MessageMediaDocument') {
        const doc = media.document;
        if (doc) {
          const attrs = doc.attributes || [];
          const videoAttr = attrs.find((a: any) => a.className === 'DocumentAttributeVideo');
          const audioAttr = attrs.find((a: any) => a.className === 'DocumentAttributeAudio');
          if (videoAttr) {
            info.mediaType = 'video';
            if (videoAttr.w) info.mediaWidth = videoAttr.w;
            if (videoAttr.h) info.mediaHeight = videoAttr.h;
            if (videoAttr.duration) info.mediaDuration = videoAttr.duration;
          } else if (audioAttr) {
            info.mediaType = 'voice';
            if (audioAttr.duration) info.mediaDuration = audioAttr.duration;
          } else if (attrs.some((a: any) => a.className === 'DocumentAttributeSticker')) info.mediaType = 'sticker';
          else info.mediaType = 'file';
          if (doc.mimeType) info.mediaMimeType = doc.mimeType;
          const fnAttr = attrs.find((a: any) => a.className === 'DocumentAttributeFilename');
          if (fnAttr) info.fileName = fnAttr.fileName;
          if (typeof doc.size === 'number') info.fileSize = doc.size;
        }
      }
    }

    if (msg.reactions) {
      const results = (msg.reactions as any).results;
      if (results) {
        info.reactions = results
          .filter((r: any) => r.reaction && r.count)
          .map((r: any) => ({
            emoji: r.reaction?.emoticon || '❓',
            count: r.count || 0,
          }));
      }
    }

    if (msg.replyTo?.replyToMsgId) info.replyToId = msg.replyTo.replyToMsgId;
    if (msg.fwdFrom?.fromName) info.forwardFrom = msg.fwdFrom.fromName;

    return info;
  }

  // --- API Methods ---

  async getMe(): Promise<Api.User> {
    if (!this.client) throw new Error('Not connected');
    return await this.client.getMe() as Api.User;
  }

  async getDialogs(limit = 100): Promise<DialogInfo[]> {
    if (!this.client) throw new Error('Not connected');
    const dialogs = await this.client.getDialogs({ limit });
    const results: DialogInfo[] = [];

    for (const d of dialogs) {
      const chatId = d.id?.toString() || '0';
      const name = this.getEntityName(d.entity);
      const isForum = (d.entity as any)?.forum === true;

      const entity = d.entity as any;
      const hasPhoto = !!(entity?.photo);
      const type = entity?.className === 'User' ? 'user' as const
        : entity?.className === 'Channel' ? (entity.megagroup ? 'supergroup' as const : 'channel' as const)
        : 'group' as const;

      if (isForum) {
        try {
          const topics = await this.getForumTopics(chatId);
          for (const topic of topics) {
            results.push({
              id: `${chatId}:${topic.id}`,
              chatId,
              topicId: topic.id,
              name: `${name} / ${topic.title || 'General'}`,
              lastMessage: '',
              lastMessageTime: topic.date || 0,
              unreadCount: topic.unreadCount || 0,
              isForum: true,
              groupName: name,
              topicName: topic.title || 'General',
              hasPhoto,
              type,
            });
          }
        } catch {
          results.push({
            id: chatId, chatId, name,
            lastMessage: d.message?.message || '',
            lastMessageTime: d.message?.date || 0,
            unreadCount: d.unreadCount || 0,
            isForum: true,
            hasPhoto,
            type,
          });
        }
      } else {
        results.push({
          id: chatId, chatId, name,
          lastMessage: d.message?.message || '',
          lastMessageTime: d.message?.date || 0,
          unreadCount: d.unreadCount || 0,
          isForum: false,
          hasPhoto,
          type,
        });
      }
    }
    return results;
  }

  private async getForumTopics(chatId: string): Promise<Api.ForumTopic[]> {
    if (!this.client) throw new Error('Not connected');
    const cached = this.forumTopicsCache.get(chatId);
    if (cached) return cached;

    const entity = await this.client.getEntity(chatId);
    const result = await this.client.invoke(
      new Api.channels.GetForumTopics({
        channel: entity as any,
        limit: 100,
        offsetDate: 0,
        offsetId: 0,
        offsetTopic: 0,
      })
    );
    const topics = (result.topics || []).filter(
      (t): t is Api.ForumTopic => t instanceof Api.ForumTopic
    );
    this.forumTopicsCache.set(chatId, topics);
    return topics;
  }

  async getMessages(dialogId: string, limit = 20, offsetId?: number): Promise<MessageInfo[]> {
    if (!this.client) throw new Error('Not connected');

    const cacheKey = `${dialogId}|${limit}|${offsetId || 0}`;
    const cached = this.messagesCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < 20_000) {
      return cached.data;
    }

    const { chatId, topicId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    const opts: any = { limit };
    if (topicId) opts.replyTo = topicId;
    if (offsetId) opts.offsetId = offsetId;

    const msgs = await this.client.getMessages(entity, opts);
    const results: MessageInfo[] = [];

    // Resolve sender entities once per unique sender (much faster than per-message lookups)
    const senderIds = Array.from(new Set(msgs.map((m: any) => m.senderId?.toString()).filter(Boolean))) as string[];
    const senderNames = new Map<string, string>();
    await Promise.all(senderIds.map(async (sid) => {
      try {
        const sender = await this.client!.getEntity(sid);
        senderNames.set(sid, this.getEntityName(sender));
      } catch { /* ignore */ }
    }));

    for (const msg of msgs) {
      const info = this.rawMessageToInfo(msg);
      const sid = msg.senderId?.toString();
      if (sid && senderNames.has(sid)) {
        info.senderName = senderNames.get(sid)!;
      }
      results.push(info);
    }

    const out = results.reverse();
    this.messagesCache.set(cacheKey, { ts: Date.now(), data: out });
    return out;
  }

  async sendMessage(dialogId: string, text: string, replyTo?: number): Promise<MessageInfo> {
    if (!this.client) throw new Error('Not connected');
    const { chatId, topicId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    const opts: any = { message: text };
    if (topicId) opts.replyTo = topicId;
    if (replyTo) opts.replyTo = replyTo;

    const msg = await this.client.sendMessage(entity, opts);
    this.messagesCache.clear();
    return this.rawMessageToInfo(msg);
  }

  async editMessage(dialogId: string, messageId: number, text: string): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    await this.client.editMessage(entity, { message: messageId, text });
    this.messagesCache.clear();
  }

  async deleteMessage(dialogId: string, messageId: number): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    await this.client.deleteMessages(entity, [messageId], { revoke: true });
    this.messagesCache.clear();
  }

  async markAsRead(dialogId: string, messageId: number): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    await this.client.markAsRead(entity, messageId);
  }

  async sendReaction(dialogId: string, messageId: number, emoji: string): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    await this.client.invoke(
      new Api.messages.SendReaction({
        peer: entity,
        msgId: messageId,
        reaction: [new Api.ReactionEmoji({ emoticon: emoji })],
      })
    );
  }

  async searchMessages(dialogId: string, query: string, limit = 20): Promise<MessageInfo[]> {
    if (!this.client) throw new Error('Not connected');
    const { chatId, topicId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    const opts: any = { limit, search: query };
    if (topicId) opts.replyTo = topicId;

    const msgs = await this.client.getMessages(entity, opts);
    const results: MessageInfo[] = [];

    const senderIds = Array.from(new Set(msgs.map((m: any) => m.senderId?.toString()).filter(Boolean))) as string[];
    const senderNames = new Map<string, string>();
    await Promise.all(senderIds.map(async (sid) => {
      try {
        const sender = await this.client!.getEntity(sid);
        senderNames.set(sid, this.getEntityName(sender));
      } catch { /* ignore */ }
    }));

    for (const msg of msgs) {
      const info = this.rawMessageToInfo(msg);
      const sid = msg.senderId?.toString();
      if (sid && senderNames.has(sid)) {
        info.senderName = senderNames.get(sid)!;
      }
      results.push(info);
    }
    return results;
  }

  async downloadMedia(messageId: number, dialogId: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    const msgs = await this.client.getMessages(entity, { ids: [messageId] });
    const msg = msgs?.[0];
    if (!msg?.media) return null;

    const buffer = await this.client.downloadMedia(msg, {});
    if (!buffer || !Buffer.isBuffer(buffer)) return null;

    // Determine MIME type
    const media = msg.media as any;
    let mimeType = 'application/octet-stream';
    if (media?.document?.mimeType) {
      mimeType = media.document.mimeType;
    } else if (media?.className === 'MessageMediaPhoto') {
      mimeType = 'image/jpeg'; // Telegram photos are always JPEG
    }
    return { buffer, mimeType };
  }

  async sendFile(dialogId: string, buffer: Buffer, fileName: string, mimeType?: string, caption?: string): Promise<MessageInfo> {
    if (!this.client) throw new Error('Not connected');
    const { chatId, topicId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    const file = new CustomFile(fileName, buffer.length, '', buffer);
    const msg = await this.client.sendFile(entity, {
      file,
      caption: caption || '',
      forceDocument: !(mimeType && mimeType.startsWith('image/')),
      replyTo: topicId,
    });
    this.messagesCache.clear();
    return this.rawMessageToInfo(msg);
  }

  async sendVoice(dialogId: string, buffer: Buffer, duration: number, waveform?: number[]): Promise<MessageInfo> {
    if (!this.client) throw new Error('Not connected');
    const { chatId, topicId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    // Pack waveform into 5-bit format (Telegram's format)
    let waveformBuffer: Buffer | undefined;
    if (waveform && waveform.length > 0) {
      const byteLen = Math.ceil(waveform.length * 5 / 8);
      waveformBuffer = Buffer.alloc(byteLen);
      for (let i = 0; i < waveform.length; i++) {
        const val = Math.min(31, Math.max(0, Math.round(waveform[i])));
        const byteIdx = Math.floor(i * 5 / 8);
        const bitIdx = (i * 5) % 8;
        waveformBuffer[byteIdx] |= (val << bitIdx) & 0xff;
        if (bitIdx > 3 && byteIdx + 1 < byteLen) {
          waveformBuffer[byteIdx + 1] |= (val >> (8 - bitIdx)) & 0xff;
        }
      }
    }

    const msg = await this.client.sendFile(entity, {
      file: buffer,
      voiceNote: true,
      attributes: [
        new Api.DocumentAttributeAudio({
          voice: true,
          duration: Math.round(duration),
          waveform: waveformBuffer,
        }),
      ],
      replyTo: topicId,
    });
    this.messagesCache.clear();
    return this.rawMessageToInfo(msg);
  }

  async sendTyping(dialogId: string): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId, topicId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    await this.client.invoke(
      new Api.messages.SetTyping({
        peer: entity,
        topMsgId: topicId,
        action: new Api.SendMessageTypingAction(),
      })
    );
  }

  async getDialogInfo(dialogId: string): Promise<Record<string, unknown>> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    let about: string | undefined;
    try {
      const full = await this.client.invoke(
        new Api.messages.GetFullChat({ chatId: bigInt(chatId) })
      );
      about = (full as any)?.fullChat?.about;
    } catch { /* ignore */ }

    return {
      id: chatId,
      name: this.getEntityName(entity),
      about,
    };
  }

  async getUserProfile(userId: string): Promise<Record<string, unknown>> {
    if (!this.client) throw new Error('Not connected');
    const entity = await this.client.getEntity(userId) as any;
    return {
      id: userId,
      name: this.getEntityName(entity),
      username: entity.username,
      phone: entity.phone,
    };
  }

  async getProfilePhoto(userId: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
    if (!this.client) throw new Error('Not connected');
    const entity = await this.client.getEntity(userId);
    const buffer = await this.client.downloadProfilePhoto(entity);
    if (!buffer || !Buffer.isBuffer(buffer)) return null;
    return { buffer, mimeType: 'image/jpeg' };
  }

  // --- Forward Messages ---

  async forwardMessages(fromDialogId: string, toDialogId: string, messageIds: number[]): Promise<MessageInfo[]> {
    if (!this.client) throw new Error('Not connected');
    const { chatId: fromChatId } = this.parseDialogId(fromDialogId);
    const { chatId: toChatId } = this.parseDialogId(toDialogId);
    const fromEntity = await this.client.getEntity(fromChatId);
    const toEntity = await this.client.getEntity(toChatId);

    const result = await this.client.forwardMessages(toEntity, {
      messages: messageIds,
      fromPeer: fromEntity,
    });

    this.messagesCache.clear();
    const msgs = Array.isArray(result) ? result : [result];
    return msgs
      .filter((m): m is Api.Message => m instanceof Api.Message)
      .map((m) => this.rawMessageToInfo(m));
  }

  // --- Pin / Unpin ---

  async pinMessage(dialogId: string, messageId: number, silent?: boolean): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    await this.client.pinMessage(entity, messageId, { notify: !silent });
  }

  async unpinMessage(dialogId: string, messageId: number): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    await this.client.invoke(
      new Api.messages.UpdatePinnedMessage({
        peer: entity,
        id: messageId,
        unpin: true,
      })
    );
  }

  // --- Archive / Unarchive ---

  async archiveChat(dialogId: string): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    await this.client.invoke(
      new Api.folders.EditPeerFolders({
        folderPeers: [
          new Api.InputFolderPeer({
            peer: entity as unknown as Api.TypeInputPeer,
            folderId: 1,
          }),
        ],
      })
    );
  }

  async unarchiveChat(dialogId: string): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);
    await this.client.invoke(
      new Api.folders.EditPeerFolders({
        folderPeers: [
          new Api.InputFolderPeer({
            peer: entity as unknown as Api.TypeInputPeer,
            folderId: 0,
          }),
        ],
      })
    );
  }

  // --- Mute ---

  async muteChat(dialogId: string, duration?: number): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    // duration: undefined = unmute, 0 = forever, >0 = seconds
    let muteUntil: number;
    if (duration === undefined) {
      muteUntil = 0; // unmute
    } else if (duration === 0) {
      muteUntil = 2147483647; // max int32 = forever
    } else {
      muteUntil = Math.floor(Date.now() / 1000) + duration;
    }

    await this.client.invoke(
      new Api.account.UpdateNotifySettings({
        peer: new Api.InputNotifyPeer({ peer: entity as unknown as Api.TypeInputPeer }),
        settings: new Api.InputPeerNotifySettings({
          muteUntil,
        }),
      })
    );
  }

  // --- Scheduled Messages ---

  async sendMessageScheduled(dialogId: string, text: string, scheduleDate: number, replyTo?: number): Promise<MessageInfo> {
    if (!this.client) throw new Error('Not connected');
    const { chatId, topicId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    const opts: any = { message: text, schedule: scheduleDate };
    if (topicId) opts.replyTo = topicId;
    if (replyTo) opts.replyTo = replyTo;

    const msg = await this.client.sendMessage(entity, opts);
    this.messagesCache.clear();
    return this.rawMessageToInfo(msg);
  }

  async getScheduledMessages(dialogId: string): Promise<MessageInfo[]> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    const result = await this.client.invoke(
      new Api.messages.GetScheduledHistory({
        peer: entity,
        hash: bigInt(0),
      })
    );

    const msgs = (result as any).messages || [];
    return msgs
      .filter((m: any): m is Api.Message => m instanceof Api.Message)
      .map((m: Api.Message) => this.rawMessageToInfo(m));
  }

  // --- Drafts ---

  async getDraft(dialogId: string): Promise<{ text: string; replyTo?: number; date?: number } | null> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    const result = await this.client.invoke(
      new Api.messages.GetPeerDialogs({
        peers: [new Api.InputDialogPeer({ peer: entity as unknown as Api.TypeInputPeer })],
      })
    );

    const dialog = (result as any).dialogs?.[0];
    const draft = dialog?.draft;
    if (!draft || draft.className === 'DraftMessageEmpty') return null;

    return {
      text: draft.message || '',
      replyTo: draft.replyTo?.replyToMsgId,
      date: draft.date,
    };
  }

  async saveDraft(dialogId: string, text: string, replyTo?: number): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    await this.client.invoke(
      new Api.messages.SaveDraft({
        peer: entity,
        message: text,
        replyTo: replyTo
          ? new Api.InputReplyToMessage({ replyToMsgId: replyTo })
          : undefined,
      })
    );
  }

  async clearDraft(dialogId: string): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const entity = await this.client.getEntity(chatId);

    await this.client.invoke(
      new Api.messages.SaveDraft({
        peer: entity,
        message: '',
      })
    );
  }

  // --- Folders ---

  async getFolders(): Promise<{ id: number; title: string }[]> {
    if (!this.client) throw new Error('Not connected');
    const result = await this.client.invoke(new Api.messages.GetDialogFilters());
    const filters = (result as any).filters || result;
    return (Array.isArray(filters) ? filters : [])
      .filter((f: any) => f.className === 'DialogFilter' || f.className === 'DialogFilterChatlist')
      .map((f: any) => ({
        id: f.id,
        title: f.title,
      }));
  }

  async createFolder(title: string, includePeerIds?: string[], excludePeerIds?: string[]): Promise<{ id: number }> {
    if (!this.client) throw new Error('Not connected');

    // Get existing filters to determine next ID
    const existing = await this.getFolders();
    const nextId = existing.length > 0 ? Math.max(...existing.map((f) => f.id)) + 1 : 2;

    const includePeers: Api.TypeInputPeer[] = [];
    if (includePeerIds) {
      for (const pid of includePeerIds) {
        const e = await this.client.getEntity(pid);
        includePeers.push(e as unknown as Api.TypeInputPeer);
      }
    }

    const excludePeers: Api.TypeInputPeer[] = [];
    if (excludePeerIds) {
      for (const pid of excludePeerIds) {
        const e = await this.client.getEntity(pid);
        excludePeers.push(e as unknown as Api.TypeInputPeer);
      }
    }

    await this.client.invoke(
      new Api.messages.UpdateDialogFilter({
        id: nextId,
        filter: new Api.DialogFilter({
          id: nextId,
          title: title as unknown as Api.TypeTextWithEntities,
          pinnedPeers: [],
          includePeers,
          excludePeers,
        }),
      })
    );

    return { id: nextId };
  }

  async updateFolder(folderId: number, title: string, includePeerIds?: string[], excludePeerIds?: string[]): Promise<void> {
    if (!this.client) throw new Error('Not connected');

    const includePeers: Api.TypeInputPeer[] = [];
    if (includePeerIds) {
      for (const pid of includePeerIds) {
        const e = await this.client.getEntity(pid);
        includePeers.push(e as unknown as Api.TypeInputPeer);
      }
    }

    const excludePeers: Api.TypeInputPeer[] = [];
    if (excludePeerIds) {
      for (const pid of excludePeerIds) {
        const e = await this.client.getEntity(pid);
        excludePeers.push(e as unknown as Api.TypeInputPeer);
      }
    }

    await this.client.invoke(
      new Api.messages.UpdateDialogFilter({
        id: folderId,
        filter: new Api.DialogFilter({
          id: folderId,
          title: title as unknown as Api.TypeTextWithEntities,
          pinnedPeers: [],
          includePeers,
          excludePeers,
        }),
      })
    );
  }

  async deleteFolder(folderId: number): Promise<void> {
    if (!this.client) throw new Error('Not connected');
    await this.client.invoke(
      new Api.messages.UpdateDialogFilter({
        id: folderId,
      })
    );
  }

  // --- Create Groups/Channels ---

  async createGroup(title: string, userIds: string[], type: 'group' | 'supergroup' | 'channel'): Promise<Record<string, unknown>> {
    if (!this.client) throw new Error('Not connected');

    if (type === 'group') {
      const users: Api.TypeInputUser[] = [];
      for (const uid of userIds) {
        const entity = await this.client.getEntity(uid);
        users.push(entity as unknown as Api.TypeInputUser);
      }

      const result = await this.client.invoke(
        new Api.messages.CreateChat({
          title,
          users,
        })
      );
      const updates = result as any;
      const chat = updates.chats?.[0];
      return {
        id: chat?.id?.toString(),
        title: chat?.title || title,
        type: 'group',
      };
    } else {
      // supergroup or channel
      const result = await this.client.invoke(
        new Api.channels.CreateChannel({
          title,
          about: '',
          megagroup: type === 'supergroup',
          broadcast: type === 'channel',
        })
      );
      const updates = result as any;
      const channel = updates.chats?.[0];

      // Invite users if any
      if (userIds.length > 0 && channel) {
        const users: Api.TypeInputUser[] = [];
        for (const uid of userIds) {
          const entity = await this.client.getEntity(uid);
          users.push(entity as unknown as Api.TypeInputUser);
        }
        try {
          await this.client.invoke(
            new Api.channels.InviteToChannel({
              channel: channel as unknown as Api.TypeInputChannel,
              users,
            })
          );
        } catch { /* some users may not be invitable */ }
      }

      return {
        id: channel?.id?.toString(),
        title: channel?.title || title,
        type,
      };
    }
  }

  // --- Bot Inline Queries ---

  async getInlineBotResults(botUsername: string, query: string, dialogId: string): Promise<Record<string, unknown>> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const bot = await this.client.getEntity(botUsername);
    const peer = await this.client.getEntity(chatId);

    const result = await this.client.invoke(
      new Api.messages.GetInlineBotResults({
        bot: bot as unknown as Api.TypeInputUser,
        peer: peer as unknown as Api.TypeInputPeer,
        query,
        offset: '',
      })
    );

    return {
      queryId: (result as any).queryId?.toString(),
      results: ((result as any).results || []).map((r: any) => ({
        id: r.id,
        type: r.type,
        title: r.title || r.sendMessage?.message,
      })),
    };
  }

  async sendInlineBotResult(
    botUsername: string,
    queryId: string,
    resultId: string,
    dialogId: string,
  ): Promise<Record<string, unknown>> {
    if (!this.client) throw new Error('Not connected');
    const { chatId } = this.parseDialogId(dialogId);
    const peer = await this.client.getEntity(chatId);

    const result = await this.client.invoke(
      new Api.messages.SendInlineBotResult({
        peer: peer as unknown as Api.TypeInputPeer,
        queryId: bigInt(queryId),
        id: resultId,
        randomId: bigInt(Math.floor(Math.random() * 1e15)),
      })
    );

    this.messagesCache.clear();
    return { ok: true, updates: (result as any).className };
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.disconnect();
      this.connected = false;
    }
  }

  private parseDialogId(id: string): { chatId: string; topicId?: number } {
    const parts = id.split(':');
    if (parts.length === 2) return { chatId: parts[0], topicId: parseInt(parts[1], 10) };
    return { chatId: id };
  }

  private getEntityName(entity: unknown): string {
    const e = entity as any;
    if (!e) return 'Unknown';
    if (e.title) return e.title;
    const parts = [e.firstName, e.lastName].filter(Boolean);
    return parts.join(' ') || e.username || 'Unknown';
  }
}
