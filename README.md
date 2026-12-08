# Android Screen Mirror для VS Code

Транслируйте экран Android-устройства по USB и управляйте им прямо во вкладке редактора VS Code — на базе `scrcpy-server`, `ffmpeg` и локального рендерера на Canvas через WebSocket без внешних зависимостей.

## Возможности

- **Нативная вкладка VS Code**: работает во вкладке редактора (совместимо с Code - OSS и стандартным VS Code без необходимости поддержки H.264 в WebCodecs).
- **Трансляция с низкой задержкой**: прямое декодирование H.264 → MJPEG с передачей по локальному бинарному WebSocket и автоматическим пропуском кадров для предотвращения накопления задержки.
- **Полное управление мышью**: левая кнопка и перетаскивание для касаний и свайпов, правая кнопка — **Назад (Back)**, средняя кнопка — **Домой (Home)**, а также кнопки на панели инструментов (**Питание**, **Назад**, **Домой**, **Недавние**, **Развернуть**, **Переподключить**).
- **Без npm-зависимостей**: написан исключительно на стандартной библиотеке Node.js.
- **Широкая поддержка протоколов**: поддерживает как `scrcpy` v3, так и `scrcpy` v4 / v5+.

## Требования

Установите следующие консольные утилиты и убедитесь, что они добавлены в `PATH`:

- **ADB** (`android-tools` / Android Platform Tools)
- **scrcpy** (включает `scrcpy` и `scrcpy-server`)
- **FFmpeg** (`ffmpeg`)

### Быстрая установка зависимостей

- **Arch Linux:** `sudo pacman -S android-tools scrcpy ffmpeg`
- **Ubuntu / Debian:** `sudo apt install adb scrcpy ffmpeg`
- **macOS (Homebrew):** `brew install android-platform-tools scrcpy ffmpeg`
- **Windows (winget):** `winget install Genymobile.scrcpy Gyan.FFmpeg`

Включите **Отладку по USB (USB Debugging)** на вашем Android-устройстве (на устройствах Xiaomi/POCO также включите параметр *Отладка по USB (Настройки безопасности)*, чтобы разрешить ввод с мыши).

## Использование

1. Подключите Android-устройство по USB и разблокируйте экран.
2. Нажмите **Android Mirror** в правом нижнем углу строки состояния или выполните команду `Android Mirror: Open Screen Tab (USB)` через палитру команд (`Ctrl+Shift+P`).

## Настройки расширения

| Параметр | По умолчанию | Описание |
|---|---|---|
| `androidMirror.deviceSerial` | `""` | Конкретный серийный номер ADB (пусто = автовыбор USB-устройства) |
| `androidMirror.scrcpyServerPath` | `""` | Пользовательский путь к `scrcpy-server` (пусто = автоопределение) |
| `androidMirror.adbPath` | `"adb"` | Путь к исполняемому файлу `adb` |
| `androidMirror.scrcpyPath` | `"scrcpy"` | Путь к исполняемому файлу `scrcpy` |
| `androidMirror.ffmpegPath` | `"ffmpeg"` | Путь к исполняемому файлу `ffmpeg` |
| `androidMirror.maxSize` | `1024` | Максимальный размер видео по большей стороне в пикселях (`320`–`2160`) |
| `androidMirror.bitRate` | `4000000` | Битрейт H.264 в бит/с |
| `androidMirror.maxFps` | `60` | Максимальная частота кадров потока (`15`–`120`) |
| `androidMirror.jpegQuality` | `7` | Качество MJPEG (`2` — максимальная чёткость, `15` — максимальная скорость) |
| `androidMirror.stayAwake` | `true` | Не выключать экран телефона во время трансляции |

## Устранение неполадок

Откройте **Вид → Вывод (View → Output)** (`Ctrl+Shift+U`) и выберите **Android Screen Mirror**, чтобы посмотреть логи `adb`, `scrcpy-server` и `ffmpeg`.

## Лицензия

MIT