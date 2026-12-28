# Сквозная модель данных

Главный вопрос платформы: как хранить объекты десятков модулей так, чтобы они
были связаны, искабельны и доступны AI — и при этом не превратились в EAV-кашу,
где каждый запрос стоит пяти джойнов.

## Решение: гибрид (ADR [ADR 0002](../decisions/0002-entity-registry.md))

**У каждого модуля свои нормальные таблицы — в своей схеме БД.** Задача это
таблица `mod_tasks.task` с типизированными колонками, а не строки в
`attribute_value`. Запросы быстрые, схема читаемая, индексы честные. Чужую схему
модуль не читает — это запрещено правами роли БД, а не договорённостью
([ADR 0008](../decisions/0008-module-schema-isolation.md)); межмодульных внешних ключей не существует.

**Плюс обязательная регистрация в ядре.** Создание любой сущности пишет строку в
`entity` — в той же транзакции, через command bus.

```
entity
  id            uuid          -- глобальный id объекта в платформе
  tenant_id     uuid
  type          text          -- 'tasks.task', 'crm.deal', 'messenger.channel'
  module        text
  title         text          -- денормализовано для поиска/связей/AI
  state         text          -- нормализованное состояние: open/closed/archived
  url           text
  audience      uuid[]        -- кто видит: null — всё пространство (и гости), список людей, маркер AUDIENCE_MEMBERS — все, кроме гостей ([ADR 0019](../decisions/0019-members-audience-and-read-only-discussions.md) §1)
  owner_id      uuid          -- кто отвечает за объект (S1, [ADR 0018](../decisions/0018-core-extensions-s1.md) §1)
  acl_ref       uuid          -- видимость = видимость сущности-корня (S1, [ADR 0018](../decisions/0018-core-extensions-s1.md) §1)
  class_audience jsonb        -- кто читает поля personal/restricted (S1, [ADR 0018](../decisions/0018-core-extensions-s1.md) §5)
  created_at / updated_at / deleted_at
  search_vector tsvector
  embedding     vector        -- семантический поиск (S2)
```

Это даёт то, ради чего затевается платформа:

- **связи между чем угодно** без знания модулей друг о друге;
- **один поиск** по всей работе компании;
- **один таймлайн** и один входящий;
- **AI-контекст** — модели достаточно `entity` + запроса деталей у владельца.

Цена решения: дублирование `title`/`state` и дисциплина их синхронизации. Она
обеспечивается тем, что запись возможна только через команды
([ADR 0003](../decisions/0003-command-layer.md)), а не доброй волей разработчика модуля.

**`core.entity` — производная проекция, а не место хранения.** Авторитетная
запись живёт у владеющего модуля; строка в реестре создаётся командой. Пока
модуль в одном процессе — в той же транзакции, то есть мгновенно. Когда модуль
вынесен в сервис или в инсталляцию клиента — через outbox, at-least-once, с
ключом идемпотентности. Семантику проектируем по слабой гарантии сразу:
задержка появления объекта в общем поиске допустима и наблюдаема. Нулевая
задержка в монолите — подарок, а не контракт, иначе вынос модуля однажды сломает
продукт ([ADR 0007](../decisions/0007-pluggable-modules.md)).

## Сквозные таблицы ядра

| Таблица | Назначение |
|---|---|
| `entity` | реестр всех объектов (выше) |
| `relation` | `from_id, to_id, type, meta` — граф связей; типы объявляют модули, связь видна, только если видны оба конца ([ADR 0018](../decisions/0018-core-extensions-s1.md) §1) |
| `activity` | события по объекту: изменения, действия, системные записи |
| `discussion` / `message` | обсуждения (привязанные к объекту или самостоятельные каналы) и сообщения — вместо `comment`, [ADR 0009](../decisions/0009-discussion-core-primitive.md); сообщение — ленивый тип с `acl_ref`, треды `parent_id`, `mentions uuid[]` ([ADR 0018](../decisions/0018-core-extensions-s1.md) §2); `read_only` — читается, но не принимает нового ([ADR 0019](../decisions/0019-members-audience-and-read-only-discussions.md) §2) |
| `message_reaction` / `message_revision` | реакции на сообщение и прежние тексты при правке ([ADR 0018](../decisions/0018-core-extensions-s1.md) §2); `read_state` — не ядро, у messenger |
| `attachment` | файлы, привязанные к любому объекту |
| `label` | метки/теги, общие для модулей |
| `custom_field` / `custom_value` | пользовательские поля (здесь EAV оправдан) |
| `permission_rule` | правила доступа на объект (позже); `acl_ref` с S1 ссылается не на правило, а на сущность-корень ([ADR 0018](../decisions/0018-core-extensions-s1.md) §1) |
| `automation` | правила «если — то» |
| `inbox_item` | единый входящий: сущность у одного получателя (`audience = [получатель]`), состояния open / later / done / not_for_me — вместо `notification` ([ADR 0018](../decisions/0018-core-extensions-s1.md) §3) |
| `group_member` | `group_id` (`<module>.<name>`), `account_id`, `added_by`, `added_at` — участники групп модулей (`crm.managers`); уходит вместе с членством в пространстве ([ADR 0018](../decisions/0018-core-extensions-s1.md) §6) |
| `field_class_override` | `type`, `field`, `class`, `changed_by`, `changed_at`, `applied_at` — переопределение класса поля админом, без перезапуска; `applied_at < changed_at` — job `core.field.reclass` ещё не довёл поток и индекс ([ADR 0014](../decisions/0014-field-sensitivity-classes.md), [ADR 0018](../decisions/0018-core-extensions-s1.md) §5) |
| `audit_log` | все выполненные команды: кто, что, чем (UI/API/автоматизация/AI) |
| `outbox` | исходящие доменные события |

## Модель задачи (модуль `tasks`, S0)

Опорная сущность всей платформы: на неё будут ссылаться CRM, финансы.

```
task: id, tenant_id, key (ONB-12, меняется при переносе), project_id (NULL = приватная),
      parent_id (≤ 3 уровней), title, description, status_id, priority, assignee_id (один),
      start_on + start_time (When), due_on (Deadline), recurrence (RRULE + from_completion),
      repeat_of, occurrence, position, completed_at, deleted_at (корзина 30 дней),
      created_by, source, from_template
task_key_alias: tenant_id, key, task_id          -- старые ключи после переноса (ссылки не ломаются)
task_follower:  task_id, person_id               -- подписка = поле объекта (F20)
task_reminder:  task_id, person_id, remind_at, fired_at   -- на человека, не на задачу
project: id, space_id, key, name, color, is_private, archived, workflow (статусы по порядку)
status:  id, project_id, name, category (todo|doing|done|cancelled), position
dependency: from_task, to_task, type (blocks|relates|duplicates)
label:  tenant_id, name, color                    -- на пространство, не на проект
task_view: id, owner_id, shared_project_id, scope, layout, query, group_by, sort_by
task_template: id, owner_id, name, title, description, priority, labels, project_id, subtasks[]
```

Решения (, владелец утвердил 2026-09-25):
- **Кастомные статусы с категорией**, workflow на проект — иначе отчёты и
  автоматизации не смогут спросить «завершена ли задача». Статус фиксирует, а не
  запрещает переходы.
- **Два времени:** When (`start_on`, когда делаю) и Deadline (`due_on`, жёсткий
  край). Просроченный When не «красный».
- **Один исполнитель + подписчики.** Прежнее «несколько исполнителей — заложить
  сразу» отменено: задача на троих — ничья; совместная работа — подзадачи.
- **Повторения через RRULE**, каждое вхождение — **отдельная задача** со ссылкой
  `repeat_of`; следующее создаётся при завершении текущего.
- **Задача без проекта приватна** — видят создатель и исполнитель
  ([ADR 0013](../decisions/0013-task-model-v1.md)).
- **`source`** — откуда объект появился (ввод, письмо, чат, AI, импорт): нужен
  для доверия к AI и для аналитики.
- `estimate`/`spent` — не в модуле задач (учёт времени — модуль S3).

## Соглашения

- Время — UTC в хранении, таймзона пользователя на отображении; повторения
  считаются в таймзоне владельца правила.
- Мягкое удаление везде; жёсткое — отдельной операцией с ретеншном.
- Каждая таблица модуля: `tenant_id` + RLS ([ADR 0005](../decisions/0005-multitenancy.md)), своя схема
  и своя роль БД ([ADR 0008](../decisions/0008-module-schema-isolation.md)).
- Кросс-модульное чтение — query API, события или материализованная проекция в
  схеме читателя. JOIN между схемами модулей не существует как приём.
- Денормализация разрешена только в ядре и только через команды.

Связано: [core](core.md), [module-contract](module-contract.md), [ai-layer](ai-layer.md), [ADR 0018](../decisions/0018-core-extensions-s1.md),
[ADR 0019](../decisions/0019-members-audience-and-read-only-discussions.md).
