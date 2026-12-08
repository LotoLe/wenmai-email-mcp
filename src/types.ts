/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

export type EmailConnectorProviderId = 'outlook' | '163' | 'gmail';

export type EmailConnectorPermissionMode = 'read_and_draft' | 'allow_send';

export type EmailConnectorErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'UNSAFE_LOGIN'
  | 'NETWORK_ERROR'
  | 'OAUTH_CLIENT_MISSING'
  | 'AUTHORIZATION_FAILED'
  | 'SECURE_STORAGE_UNAVAILABLE'
  | 'CANCELED'
  | 'UNKNOWN';

export type ImapSmtpStoredCredential = {
  id?: string;
  kind: 'imap_smtp';
  provider: '163' | 'gmail';
  email: string;
  authCode: string;
  displayName?: string;
  isDefault?: boolean;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  enabled: boolean;
  permissionMode: EmailConnectorPermissionMode;
  source?: 'vault' | 'env';
  connectedAt: number;
  updatedAt: number;
};

export type OutlookStoredCredential = {
  id?: string;
  kind: 'outlook_oauth';
  provider: 'outlook';
  email?: string;
  displayName?: string;
  isDefault?: boolean;
  clientId?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  enabled: boolean;
  permissionMode: EmailConnectorPermissionMode;
  source?: 'vault' | 'env';
  connectedAt?: number;
  updatedAt: number;
};

export type StoredEmailProviderCredential = ImapSmtpStoredCredential | OutlookStoredCredential;

export type StoredStandaloneVaultPayload = {
  version: 1 | 2;
  proxyUrl?: string;
  defaultOutlookClientId?: string;
  /** v2 multi-account list allowing unlimited 163 / Gmail / Outlook mailboxes. */
  accounts?: StoredEmailProviderCredential[];
  /** Legacy v1 single-account-per-provider map; automatically migrated on read. */
  providers?: Partial<Record<EmailConnectorProviderId, StoredEmailProviderCredential>>;
};

export type EmailFolderItem = {
  id: string;
  name: string;
  role?: 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive' | 'custom';
  totalMessages?: number;
  unreadMessages?: number;
};

export type EmailMessageSummary = {
  id: string;
  accountId?: string;
  accountEmail?: string;
  provider: EmailConnectorProviderId;
  folder: string;
  subject: string;
  from: string;
  to: string[];
  cc?: string[];
  date: string;
  unread: boolean;
  flagged: boolean;
  hasAttachments?: boolean;
  sizeBytes?: number;
  snippet?: string;
  internetMessageId?: string;
};

export type EmailAttachmentMeta = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
};

export type EmailMessageDetail = EmailMessageSummary & {
  bodyText: string;
  attachments: EmailAttachmentMeta[];
};

export type EmailSearchOptions = {
  folder?: string;
  query?: string;
  from?: string;
  unreadOnly?: boolean;
  sinceDate?: string;
  limit?: number;
};

export type EmailOutgoingAttachment = {
  filename: string;
  contentType?: string;
  content: Buffer;
};

export type EmailComposeInput = {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  attachments?: EmailOutgoingAttachment[];
  inReplyToMessageId?: string;
  references?: string[];
};

export type EmailUpdateFlagsInput = {
  folder?: string;
  messageId: string;
  read?: boolean;
  flagged?: boolean;
  moveToRole?: 'archive' | 'trash' | 'inbox';
  moveToFolder?: string;
};

export class EmailConnectorStageError extends Error {
  constructor(
    readonly code: EmailConnectorErrorCode,
    message: string,
    readonly detail?: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'EmailConnectorStageError';
  }
}
