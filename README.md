# Musher

[English](README.en.md) · [Руководство](GUIDE.ru.md) · [Лицензия MIT](LICENSE)

Musher запускает сценарии, в которых агенты Claude Code или Codex работают вместе с разработчиком.
Сценарий выбирает следующий шаг. Musher вызывает агентов, выполняет команды и операции Git, показывает
формы для принятия решений. После каждого шага он сохраняет контрольную точку, чтобы прерванный прогон
можно было продолжить.

## Быстрый старт

В [сценарии Hello](examples/hello/scenario.ts) агент пишет заметку, а вы принимаете её, отправляете на
доработку с комментарием или останавливаете прогон. В режиме `--dry-run` Hello берёт
[готовые ответы](examples/hello/musher.dry-run.yaml), поэтому для примера не нужны ключи API и Docker.

Понадобятся [Bun](https://bun.sh/) версии 1.3.14 или новее, Git и система с поддержкой Unix-сокетов.
Склонируйте репозиторий и запустите пример из корня проекта.

```sh
git clone https://github.com/korableg/musher.git
cd musher
bun install --frozen-lockfile
export MUSHER_STATE_DIR="$(mktemp -d /tmp/musher.XXXXXXXX)"
bin/musher run --dry-run --config examples/hello "Заметка о пользе ревью кода"
```

В форме «Заметка готова» выберите «переписать» и оставьте комментарий. Во второй раз выберите
«принять». Если вы прервёте прогон, продолжить его можно в том же сеансе терминала командой
`bin/musher resume --dry-run --config examples/hello`.

Можно передать ответ через стандартный ввод. В этом примере Musher выводит события в формате JSON Lines,
принимает первую версию заметки и завершает прогон событием `"kind":"done"`.

```sh
printf '%s\n' '{"choice":"approve"}' |
  bin/musher run --dry-run --config examples/hello --jsonl "Заметка о пользе ревью кода"
bin/musher status --config examples/hello
```

Обе команды `bin/musher` и `bun run musher` запускают CLI из исходников.
Список команд доступен через `bin/musher --help`.

## Запуск с настоящими агентами

Параметр `--config` принимает путь к YAML-файлу или каталогу с `musher.yaml`. Относительные пути
отсчитываются от каталога файла. Так выглядит минимальный `examples/hello/musher.yaml` для Claude.

```yaml
scenario:
  command: [bun, scenario.ts]
runtime:
  sbx:
    template: your-sbx-template
    pull: never
providers:
  anthropic: {}
```

1. Установите Docker Sandboxes (`sbx`) и запустите его службу. Подготовьте локальный шаблон с CLI
   провайдера и инструментами сценария. В [настройках Hello](examples/hello/musher.yaml) замените
   `your-sbx-template` его именем. При `pull: never` шаблон уже должен быть доступен локально.
2. Для Claude задайте `CLAUDE_CODE_OAUTH_TOKEN` или `ANTHROPIC_API_KEY` в окружении. Для Codex
   используйте [конфигурацию OpenAI](examples/hello/musher.sbx.yaml), замените `your-sbx-template`
   и оба значения `your-codex-model`, затем войдите через
   `mkdir -p ~/.musher/codex && CODEX_HOME=~/.musher/codex codex login`. В командах ниже
   укажите этот файл через `--config`.
3. Выполните `bin/musher doctor --config examples/hello`, затем
   `bin/musher run --config examples/hello "Заметка о пользе ревью кода"`.
   Провайдер может списать плату за вызовы модели.

## Изоляция и данные

Используйте доверенные сценарии и шаблоны. Процесс сценария запускается на хосте с вашим окружением
даже при `--dry-run`. Внутренние операции Git тоже выполняются на хосте. Агенты и команды одного
прогона используют общую виртуальную машину с доступом на запись к подключённым рабочим каталогам.
Режим агента `read_only` не обеспечивает файловую изоляцию. Команды с `in_dry_run` запускаются
в песочнице даже при `--dry-run`.

Musher хранит контрольные точки, журналы и вложения в `MUSHER_STATE_DIR` (по умолчанию `~/.musher`).
Они могут содержать конфиденциальную информацию. Храните их вне репозитория. Пример использует временный
каталог. Для продолжения в другом терминале укажите тот же путь в `MUSHER_STATE_DIR`.

## Свой сценарий

Сценарием может быть программа на любом языке, которая реализует
[ScenarioService](proto/musher/scenario/v1/scenario.proto) поверх gRPC через Unix-сокет.
Раздел [«Свой сценарий»](GUIDE.ru.md#свой-сценарий) описывает протокол, обработку ошибок и повтор шагов.

Тесты запускаются командой `bun run test`. Сборка, проверки и обновление протоколов описаны
в [инструкции для разработчиков](CONTRIBUTING.md).
Для [сторонних материалов](THIRD_PARTY_NOTICES.md) указаны их собственные лицензии.
