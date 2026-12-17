# Свой сценарий

[English](GUIDE.en.md) · [Musher](README.md)

В примере [Hello](examples/hello/scenario.ts) агент пишет заметку, а вы решаете,
принять её или отправить на доработку. Добавим шаг `measure`,
который перед согласованием покажет длину заметки.

```text
write → measure → approve
  ↑                  │
  └────── redo ──────┘
```

При выборе `redo` агент перепишет заметку, и вы увидите новую
длину. Выбор `approve` завершит прогон, а `abort` остановит его.

Чтобы открыть слайды, выполните `mdp -f -c GUIDE.md`.

---

## Скопируйте пример

Выполните команды из корня клона Musher. Убедитесь, что
каталога `my-scenario` ещё нет.

```sh
bun install --frozen-lockfile
cp -R examples/hello my-scenario
```

Все команды будем выполнять из корня проекта.
Менять будем только `my-scenario/scenario.ts`.

- В [musher.yaml](examples/hello/musher.yaml) поле `scenario.command` задаёт команду
  запуска сценария `bun scenario.ts`.
- `agents/writer.md` описывает роль и инструменты автора.
- `musher.dry-run.yaml` содержит ответы для пробного запуска.
- В `gen/` лежит код, сгенерированный из Protobuf для связи с Musher.

---

## Добавьте обработчик

В `my-scenario/scenario.ts` найдите [HANDLERS](examples/hello/scenario.ts#L139-L181).
Вставьте новый метод внутри объекта перед методом `approve`.

```ts
measure(_input, data, visit) {
  const size = Array.from(data.note).length;
  const text = 'Length: ' + size;
  visit.do({ case: 'say', value: { text } });
  return { outcome: 'done', data };
},
```

В `input` приходят задача и путь к репозиторию. Этот шаг
их не использует, поэтому параметр называется `_input`.

Из состояния `data` берём заметку. Через `visit.do` просим Musher
показать её длину. Возвращаем прежнее состояние и результат
`done` в поле `outcome`, по которому граф выберет следующий шаг.

---

## Подключите шаг к графу

В [ROUTES](examples/hello/scenario.ts#L80-L95) задайте переходы. Замените только запись `write`
двумя записями. Оставьте `approve` без изменений.

```ts
write: { done: { goto: 'measure' } },
measure: { done: { goto: 'approve' } },
```

В `NODES` так же замените запись `write`. Это описание графа
для команд `musher nodes` и `musher flows`.

```ts
{ id: 'write', routes: ['→ measure'] },
{ id: 'measure', routes: ['→ approve'] },
```

В `STAGES` между двумя этапами вставьте новый. Этот список
определяет, как терминал показывает ход работы.

```ts
{ name: 'Length', nodes: ['measure'] },
```

---

## Как вызвать агента

Все правки готовы. Посмотрим, откуда `measure` получает текст.
В [обработчике write](examples/hello/scenario.ts#L124-L149) объект `WRITER` задаёт модель и подключает
[writer.md](examples/hello/agents/writer.md) с ролью и инструментами. Функция `writePrompt`
собирает запрос из задачи и замечаний.

```ts
const call = {
  agent: WRITER, label: 'write',
  prompt: writePrompt(input, data), outputSchema: NOTE
};
const result = visit.do({ case: 'agents', value: { calls: [call] } });
```

Строгая JSON Schema `NOTE` требует строковое поле `text` и запрещает
другие поля. Проверив результат, `write` читает `written.answer?.text`
и передаёт текст следующему шагу в `data.note`.

---

## Как получить решение через форму

Обработчик `approve` показывает заметку и предлагает три варианта.
Он передаёт форму в Musher через действие `ask`.

```ts
const decision = visit.do({ case: 'ask', value: form });
```

Убедившись, что `decision.case` равен `ask`, обработчик читает
`decision.value.choice` и возвращает выбор в поле `outcome`.
Дальше действуют правила из `ROUTES`.

- `approve` завершает прогон со статусом `DONE`.
- `redo` возвращает задачу на шаг `write`. Если вы оставили
  комментарий, обработчик добавляет его в `data.remarks`,
  и `writePrompt` включает замечание в следующий запрос.
- `abort` останавливает прогон со статусом `STOPPED`.

---

## Как продолжить прерванный шаг

Сохраняйте в `Data` то, что понадобится следующим шагам.
В Hello это версия формата, текущая заметка и список замечаний.

```ts
interface Data {
  format: 1;
  note: string;
  remarks: string[];
}
```

При переходе сценарий сохраняет состояние в `checkpoint.data`,
а позицию следующего шага в `checkpoint.next`.

При повторе шага обработчик начинает сначала. Для тех же данных
и результатов вызывайте `visit.do` с теми же действиями в том же
порядке. Тогда Musher сможет подставить сохранённые ответы
агентов и форм. Команда `exec` может выполниться повторно.

---

## Как написать сценарий на другом языке

Hello уже реализует [протокол gRPC](proto/musher/scenario/v1/scenario.proto). Объекты `HANDLERS` и `ROUTES`
относятся к примеру. В своём сценарии вы сами выбираете,
как описать граф и обработчики.

Реализуйте `ScenarioService` на Unix-сокете из переменной
`MUSHER_SCENARIO_SOCKET`. Через `Describe` верните описание графа.
В двунаправленном стриме `Run` соблюдайте порядок сообщений.

1. Получите `Open` и отправьте настройки окружения в `runtime`.
2. Только для нового прогона отправьте начальный `checkpoint`.
   При продолжении `Open.resume` уже содержит позицию и данные.
3. Для каждого действия отправьте `action` и дождитесь `result`.
4. В конце шага отправьте `checkpoint` с данными и статусом.
   Для перехода укажите `NEXT` и позицию в `next`. Для завершения
   укажите `DONE` или `STOPPED`.

---

## Проверьте свой сценарий

Из корня проекта проверьте конфигурацию, посмотрите граф
и запустите пробный прогон.

```sh
bin/musher doctor --scenario --config my-scenario
bin/musher nodes --config my-scenario
bin/musher run --config my-scenario --dry-run "Note"
```

Убедитесь, что в графе между `write` и `approve` появился `measure`.

1. После сообщения `Length: 22` выберите «переписать»
   и оставьте комментарий.
2. После сообщения `Length: 16` выберите «принять».

Обе заметки взяты из [musher.dry-run.yaml](examples/hello/musher.dry-run.yaml). Для этой проверки
не нужны виртуальная машина и доступ к API модели.
