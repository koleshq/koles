/**
 * The messenger in the inbox (M3; ADR 0018 §3 and §7; mod-messenger-ux «Inbox “требует меня”»; prototype `InboxView`):
 * its sections — Questions to you, Threads (`inboxSections`; Mentions are the core's). What produces and closes the items
 * is the server's (`subscribers.ts`, ADR 0020): a question in a DM or by name, a reply in a thread, and my answer closing
 * mine — whichever client, the API or another device sent the message.
 */
import type { InboxSection } from '@koles/client';
import { INBOX_SECTIONS } from '../domain/needs-you.ts';

/** The `inboxSections` slot: the messenger's group in the inbox. */
export const inboxSections: InboxSection[] = INBOX_SECTIONS.map((s) => ({ id: s.id, title: s.title, kinds: [...s.kinds] }));
