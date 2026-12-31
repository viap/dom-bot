# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a Telegram bot for DOM psychologist team (dom-bot) built with TypeScript, grammY framework, and MongoDB. The bot handles therapy requests, client management, and psychologist workflows with a conversation-based interface.

## Development Commands

### Essential Commands
- `npm run dev` - Start development server with hot reload
- `npm run build` - Build TypeScript to dist/ folder with path transformation and asset copying
- `npm run start` - Run production build
- `npm run lint` - Lint code with ESLint (fix-dry-run mode)

### Memory Management
If you encounter heap size issues:
```bash
export NODE_OPTIONS="--max-old-space-size=8192"
```

For VSCode TypeScript performance (recommended):
```bash
export NODE_OPTIONS="--max-old-space-size=8192 --max-semi-space-size=1024"
```

Check available heap:
```bash
node -e 'console.log(v8.getHeapStatistics().heap_size_limit/(1024*1024))'
```

### VSCode Performance Optimization
The project includes optimized TypeScript and VSCode settings for better IntelliSense performance:
- Incremental compilation enabled with `.tsbuildinfo` caching
- TypeScript service memory limit set to 8GB
- Selective file watching and exclusions
- Disabled automatic package imports for faster suggestions

### Important: Webhook vs Long Polling
The bot uses long polling (`getUpdates`) via `@grammyjs/runner`. If you see webhook conflict errors, the fix is already implemented in `src/index.ts` - make sure `await domBot.api.deleteWebhook()` is called before starting the runner.

## Architecture

### Core Structure
- **Entry Point**: `src/index.ts` - Initializes runner with webhook cleanup
- **Bot Configuration**: `src/domBot.ts` - Main bot setup, middleware, and handlers
- **Conversations**: `src/conversations/` - All bot conversation flows
- **Components**: `src/components/` - Reusable UI components (MenuBlock, Form, Quiz)
- **API Layer**: `src/api/` - HTTP client for backend communication
- **Services**: `src/services/` - Database connections and external services

### Key Architectural Patterns

#### Conversation-Based Architecture

Private password requests must go through the password invitation middleware before conversations, public replies and echoes. Persist only invitation metadata before sending a forced-reply prompt. Never handle the temporary password in a conversation or log HTTP bodies on user routes.
Uses `@grammyjs/conversations` for multi-step user interactions. All conversations are registered in `src/conversations/index.ts` with the `BotConversations` manager:

- Conversations are stateful and can be entered/exited/reentered
- Each conversation has a name from `CONVERSATION_NAMES` enum
- Context preloading supported for data-heavy conversations
- Middleware system for conversation management

#### Component System

**MenuBlock**: Dynamic menu system with hierarchical navigation
- Role-based filtering using `ROLES` enum
- Pagination and search capabilities
- Submenu loading from API (users, clients, therapy requests, etc.)
- Deep linking and breadcrumb navigation
- Supports both static items and dynamic submenus via `SUBMENU_TYPES`

**Form**: Type-safe form builder for data collection
- Generic type support `Form<T extends ObjectWithPrimitiveValues>`
- Multiple input types: string, number, float, boolean, select, date
- Built-in validation and error handling
- Keyboard generation with navigation buttons
- Calendar integration for date inputs

**Quiz**: Interactive questionnaire system
- Multiple question types and languages
- Answer collection and result calculation
- Schema-based validation

#### Session Management
- Application replies confirm success only for `accepted: true` plus `stored: true`; transport/incomplete outcomes use the unknown-result hint, and thread reads have a separate error. Invoke each Telegram display once in the handler; retain only the existing bounded autoRetry for short 429 `retry_after` (no network/5xx retries). Pass `getUpdateAbortSignal(ctx)` to application displays and callback acknowledgements so watchdog release cancels waiting retries; transport checks the signal before and after each attempt. A display failure stops the action without a second hint or another API write; queued outbound delivery keeps its existing policy.
- Before switching application reply selection A → B, delete both selection fields and await `ctx.persistApplicationReplyReset()` through the current session adapter/key before reading B. Activate B only after successful history/prompt display; check watchdog release around every awaited boundary. Tests inject Telegram transport below retry through `createDomBot({ telegramTransport })` and retain the normal middleware/session chain.
- MongoDB-based session storage via `@grammyjs/storage-mongodb`
- Per-user-per-chat session isolation
- Custom session key generation: `${ctx.from.id}/${ctx.chat.id}`
- Same-key updates are serialized before session reads. Persisted `interactionState` tracks conversation compatibility, current access identity, and pending recovery; successful private command synchronization uses the top-level `syncedCommandsKey`, and notification menu deep links are session-local.

- Use read-only session storage for commands addressed to other bots (including edits and captions) and bot senders. Password input receipts still use the original adapter. During `awaitingPasswordMenuReset`, confirm `passwordResetScreen` only after authenticated menu delivery with one active root conversation and no pending recovery, before replay state is packed. Recheck the stored access key against the user and psychologist, version, consent and history before accepting a displayed choice. Clear both fields with `delete` on exit.

#### Conversation Recovery and Role Refresh
- The eligible-human/target-bot guard runs before the narrow public-application contact-link and application-message reply handlers, then `apiLoginByTelegram`. A private `/start app_<token>` shows explicit Confirm/Cancel actions; only their callback mutates the link. A private non-command reply is treated as an Application reply only when the replied bot message carries the structural `appmsg:reply:*` action, after which the API resolves the Telegram message ID authoritatively. These paths use the BOT client and short-circuit without DOM User creation/login; every other eligible interaction continues through normal authentication. Authentication fetches `/users/me` directly and aligns JWT role claims before protected routing. GET requests have a finite default timeout, with a shorter override for auth/profile calls; mutations have no default timeout.
- Psychologist profile loading happens only after aligned claims. A confirmed missing profile is not cached: the optional session field is deleted and retried on the next interaction. Direct assignment persists normal session values; clear optional BSON-backed fields with `delete`, never by assigning `undefined`.
- Recovery derives access from the authenticated session and exits incompatible history after `conversations()` initialization but before any `createConversation` middleware can replay it. Replacement entry happens only after conditional conversation registration and keeps a durable pending marker until delivery succeeds.
- Shared callback routing returns whether it handled the payload. Normal and recovery owners acknowledge once before replies or conversation entry, so failures cannot leave buttons spinning or double-answer callbacks.
- Every dom-api call inside a conversation runs through `safeExternal` (`src/common/utils/safeExternal.ts`), never a direct call or a plain `conversation.external`. Replay re-runs a conversation from its first update with that update's possibly expired token; a direct call that fails or returns different data diverges the replay, and conversations v1 then waits forever. `safeExternal` stores only safe error details (a raw AxiosError would persist the JWT header and request body in the session); keep large or private API results out of the log by returning only what the conversation needs. `createUpdateWatchdog` (after `sequentialize`) releases an update that has not settled after 5 minutes and logs `[updateWatchdog]`; `skipSessionWriteIfReleased` (after `session`) stops that update from ever saving its session, and the user's next update exits the stuck conversation with a recovery message.
- Use `safeCourseExternal(conversation, "read" | "write", task)` for versioned course operations. Return only the data the caller needs from `task`. A recorded success reuses its receipt. A fresh HTTP acknowledgement can cover either an initial write or an exact repeat. Keep the actor, selected ID, confirmed body and original token together. An uncertain write permits a read under current access. An `OPENING_BUSY` read hint identifies a blocking request and never authorizes a POST.
- Use the lower `MenuBlock` keyboard for course navigation and resolve writes against the selected target and current actor. Persist the manual command in the existing session at a wait before its first POST and distinguish a draft from an uncertain write. Replay session mutations inside `conversation.external` and use the latest authenticated context for subsequent HTTP calls.
- A completed conversation can return `screen` with `screenParent` to present a guarded result inside the existing MenuBlock tree. Keep session-form guards and client/request IDs on the screen; do not create a nested root menu for post-acceptance navigation.
- Persist the latest manual operation and attempt IDs before each POST in a separate key in the same storage adapter. A lost conversation write leaves enough evidence to keep the original command. Keep unresolved Telegram cleanup by message ID and status only. Retry with a neutral edit through the Bot API outside the conversation's per-update interceptor.
- Resolve course queue buttons against the currently displayed keyboard and keep the full ID and API version in conversation state. Re-read selected detail before actions and at form submission. The per-chat session stores the Telegram detail message ID so recovery can close it after access changes.
- Linked website requests use the displayed owner and handoff revision throughout the personal queue. Personal assignment sends use a Telegram API instance without automatic retry and a MongoDB report journal behind the existing Socket.IO poll.
- Keep the original assignment revision (including explicit legacy null), course version, owner and personal/general context through every request decision. Acceptance continuation uses its separately confirmed operation token; never replace the original input with a refreshed selection. Only a verified accepted request/client pair may supply post-acceptance actions.
- Linked general cards use the separate API `management` permission and original handoff/assignment/course versions and nullable owner; never substitute personal `handoffSelection`. Revalidate the selected card and effective action before forms and submission, use `/therapy-requests/:therapyRequestId/manage` with action-specific fields, and accept only exact `true`. Confirm linked close/delete with `coursePrompt`; deletion stays Admin-only. Old linked general cards without management remain read-only.
- Return-to-author notices are API-owned targeted `MESSAGE` notifications through existing delivery; do not send an extra notice from request conversations.
- Negotiate `therapy-reminders-v1` independently. Use the separate sender without retries, revalidate the same claim on the same connection, and synchronously check address and expiry before invoking Telegram. Persist the full technical key in `therapy_reminder_reports`; restart repeats reports only. Inject `claimedTelegramTransport` for local tests.
- Increment `src/common/consts/conversationVersion.ts` for changes to waits, Telegram/external call ordering, menu/form branching, shared conversation components, or conversations dependency versions. Deployment/logging-only changes do not require a bump; version inequality intentionally handles both upgrades and downgrades.

#### Type System
Custom type definitions in `src/common/types/`:
- `MyContext` - Extended grammY context with user data and conversation state
- `SessionData` - Session storage structure
- `ObjectWithPrimitiveValues` - Type constraints for form data
- `BotConversation` - Conversation interface

### Path Aliases
TypeScript path mapping configured for clean imports:
- `@/api/*` → `src/api/*`
- `@/common/*` → `src/common/*`  
- `@/components/*` → `src/components/*`
- `@/conversations/*` → `src/conversations/*`
- `@/services/*` → `src/services/*`
- `@/*` → `src/*`

### Environment Configuration
Environment variables in `config/.env`:
- `TOKEN` - Telegram bot token
- `MONGO_DB_*` - MongoDB connection settings
- `API_*` - Backend API configuration
- `API_WEBSOCKET_URL` - WebSocket for real-time notifications
- `POLING_DELAY` - Notification polling delay in ms (default 30000, minimum 5000)
- `APPLICATION_MESSAGE_POLLING_DELAY` - Application-message queue polling delay in ms (default 5000, minimum 1000)

### External Integrations
- **Backend API**: HTTP client in `src/api/` with auth middleware
- **WebSocket**: `NotificationListener` for real-time updates
- **MongoDB**: Session storage and conversation state
- **Telegram**: Bot API through grammY framework

## Code Patterns

### Error Handling
- Centralized error messages in `BOT_ERRORS` enum
- Try-catch blocks around conversation operations
- Graceful fallbacks for failed API calls
- Error boundary for conversation crashes

### State Management
- Session-based user state in MongoDB
- Conversation-scoped temporary state
- Deep linking for direct navigation to specific menu items
- Context preloading for performance optimization

### API Integration
- Middleware for automatic Telegram auth (`apiLoginByTelegram`)
- Dedicated pre-auth public application contact-link confirmation for private `/start app_<token>` plus its Confirm/Cancel callbacks; it is not a user-authentication path
- Typed DTOs for API communication
- Standardized HTTP methods in `src/api/common/`
- `/users/me` is the credential/role check; one bounded Telegram login realigns missing, rejected, or mismatched JWTs without `/auth/check-token` or refresh-token preflights.
- GET requests default to a 60-second timeout, auth/profile requests override it to 10 seconds, and mutating business requests have no default timeout.
- Error handling and retry logic

### UI Patterns
- Inline keyboards for menu navigation
- Reply keyboards for form inputs
- Pagination for large datasets
- Breadcrumb navigation in menus
- Search functionality with filtering

When working with this codebase, remember that most user interactions happen through conversations, menu navigation is role-based, and the bot maintains session state across interactions.
