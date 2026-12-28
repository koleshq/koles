/** The discussion UI of the core (ADR 0018 §2, D24): one set of components for every module that shows a discussion. */
export { Discussion, type DiscussionProps } from './discussion.tsx';
export { Feed, DayDivider, useFeed, useFilesIndex, useRelationIndex, SEEN_DWELL_MS, armsSeen, type FeedProps } from './feed.tsx';
export { MessageRow, type MessageRowProps, type RowActions, type RowDecor, type FileEntity } from './message-row.tsx';
export { Composer, type ComposerHandle, type ComposerProps, type ComposerTool, type ComposerToolProps } from './composer.tsx';
export { Thread, type ThreadProps } from './thread.tsx';
export { RichText, RichBlocks, parseBlocks, parseInline, parseOptions, linkedEntities, safeHref, type Block, type Inline, type ParseOptions } from './rich-text.tsx';
export { Reactions, ReactionPicker } from './reactions.tsx';
export { Avatar, MentionPicker, usePeople } from './mentions.tsx';
export { useDraft, draftKeyOf, type Draft } from './drafts.tsx';
export { DISCUSSION_PREDICTORS } from './predictors.ts';
export {
  MESSAGE_TYPE,
  DISCUSSION_TYPE,
  BODY_MAX,
  GROUP_MS,
  QUICK_REACTIONS,
  MESSAGE_DRAG_TYPE,
  QUOTE_META,
  messageOf,
  discussionKey,
  rootOf,
  feedQuery,
  threadQuery,
  belongs,
  chronological,
  sameDay,
  continuesGroup,
  dayLabel,
  timeLabel,
  excerpt,
  mentionable,
  mentionMatches,
  mentionQuery,
  mentionsIn,
  withQuote,
  type MessageData,
  type DiscussionData,
  type MessageEntity,
  type DiscussionEntity,
  type DiscussionMessage,
  type DiscussionRef,
  type Person,
  type QuoteRef,
} from './model.ts';
