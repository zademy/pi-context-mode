<div align="center">

# pi-context-mode

**Extensión nativa para [Pi](https://github.com/earendil-works/pi) que mantiene las salidas enormes fuera de la ventana de contexto: sin servidor MCP, sin dependencias npm de runtime y sin paso de build.**

[![Pi](https://img.shields.io/badge/Pi-1.10%2B-6B46C1?style=flat-square)](https://github.com/earendil-works/pi)
[![Node.js](https://img.shields.io/badge/Node.js-26%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Dependencias](https://img.shields.io/badge/dependencias%20de%20runtime-0-success?style=flat-square)](https://github.com/zademy/pi-context-mode/blob/main/package.json)
[![Licencia](https://img.shields.io/badge/licencia-MIT-f4c430?style=flat-square)](https://github.com/zademy/pi-context-mode/blob/main/LICENSE)

[Qué hace](#qué-hace) · [Instalación](#instalación) · [Herramientas](#herramientas) · [Configuración](#configuración) · [Compatibilidad](#compatibilidad-y-no-interferencia) · [Desarrollo](#desarrollo)

</div>

---

`pi-context-mode` registra nueve herramientas `pi_ctx_*`, los comandos `/pi-ctx-doctor` y `/pi-ctx-stats`, y hooks nativos de Pi que bloquean lecturas/descargas desbordadas, compactan resultados JSON gigantes guardándolos en SQLite y conservan un resumen mínimo de la sesión a través de la compactación.

Está escrito desde cero para Pi: **no usa MCP**, **no tiene dependencias npm de runtime** y **no necesita compilación**. Corre dentro del proceso de Pi y usa `node:sqlite` con FTS5 cuando está disponible; las pruebas corren directamente sobre Node 26 (type stripping de TypeScript).

## Qué hace

- **Nueve herramientas nativas** (`pi_ctx_*`) para ejecutar código, leer archivos del proyecto sin imprimirlos, lanzar comandos en lote, indexar texto, buscar contenido indexado y eventos de sesión, descargar páginas como markdown, ver estadísticas, revisar la salud y purgar datos.
- **Enrutamiento de tool calls** (hook `tool_call`): bloquea `bash curl`/`wget` que volcarían bytes crudos de una página (salvo que escriban a archivo con `-o`/`-O`), scripts inline con `fetch()`/`requests.` y `read` sin límite sobre archivos de más de 1 MB, con un mensaje corto que indica la alternativa `pi_ctx_*`. Solo se bloquean `bash` y `read`; `pi_ctx_*` y el resto de herramientas siempre pasan.
- **Compactación de resultados** (hook `tool_result`): un arreglo u objeto JSON mayor que `compressThresholdBytes` se reemplaza, antes de que lo vea el modelo, por un resumen de conteo/claves, una vista previa corta y una línea de recuperación con `pi_ctx_search`; la salida cruda se indexa bajo `res:<tool>:<epoch>`. Texto no JSON, imágenes, JSON inválido, binarios y resultados pequeños pasan intactos.
- **Sección de prompt** (hook `before_agent_start`): agrega las reglas de enrutamiento en `systemPromptOptions.sections["pi-context-mode"]`. Pi compara secciones contra el prompt anterior, así que se conserva el prefijo de caché y no se tocan las secciones de otras extensiones.
- **Memoria de sesión** (hooks `message_end`, `tool_result`, `session_before_compact`, `session_compact`): guarda prompts, comandos de bash, archivos editados, errores de herramientas y marcadores de compactación en SQLite, todo buscable con `pi_ctx_search` (incluso entre sesiones del mismo proyecto). La compactación solo se observa, nunca se reemplaza: en `session_compact` se inyecta un resumen corto de "qué estaba en curso" con `pi.sendMessage` (`deliverAs: "nextTurn"`, `display: false`) junto al resumen propio de Pi.
- **A prueba de fallos**: cada hook y cada `execute` de herramienta va envuelto; un error interno degrada a "no hacer nada" (o a un error legible en la herramienta) y nunca rompe un turno. Con `PI_CONTEXT_MODE_DEBUG=1` los errores del fail-safe se escriben en stderr.

## Requisitos

- **Pi 1.10+**: la extensión apunta a la API de extensiones de Pi 1.10 e importa `typebox` y `@earendil-works/pi-coding-agent` desde el host; ninguno es dependencia npm de este paquete.
- **Node 26** con `node:sqlite` y FTS5 para las herramientas que usan el store. Sin `node:sqlite` la extensión carga igual y cada herramienta con store devuelve un error claro; `pi_ctx_doctor` / `/pi-ctx-doctor` lo reportan.
- **Runtimes del sandbox** detectados bajo demanda (`javascript` y `typescript` vía `node`; `shell`, `python`, `ruby`, `php`, `perl`, `r`, `go`, `rust`, `csharp` cuando su toolchain está instalado). Si falta un runtime, la herramienta devuelve un error listando los que sí están instalados.

## Instalación

### Desde npm (recomendado)

```bash
pi install npm:@zademy/pi-context-mode
```

El paquete se publica con scope `@zademy` porque el nombre sin scope `pi-context-mode` ya existe en npm (otro proyecto).

### Desde GitHub

```bash
pi install git:github.com/zademy/pi-context-mode
```

Pi lee el manifiesto `pi.extensions` de `package.json` y registra el paquete en `~/.pi/agent/settings.json`. Verifica la instalación con:

```bash
pi list
```

### Instalación manual

Agrega la ruta absoluta del entry a `extensions` en `~/.pi/agent/settings.json` (o en el `.pi/settings.json` del proyecto):

```json
{
  "extensions": ["/ruta/absoluta/a/pi-context-mode/extensions/index.ts"]
}
```

Después de cambiar la configuración, reinicia Pi o ejecuta `/reload`. Esta extensión nunca escribe en `settings.json` ni en `mcp.json`; instalar y desinstalar son siempre acciones explícitas tuyas. La guía paso a paso (verificación, desinstalación y limpieza de una entrada MCP vieja) está en [docs/install.md](https://github.com/zademy/pi-context-mode/blob/main/docs/install.md).

## Herramientas

Las nueve herramientas se registran como herramientas nativas de Pi (`pi.registerTool`); ninguna sobrescribe un nombre integrado.

| Herramienta | Parámetros | Qué hace |
|---|---|---|
| `pi_ctx_execute` | `language`, `code`, opcional `timeout_ms` | Ejecuta código en un subproceso aislado y devuelve solo stdout (truncado a `maxOutputBytes`). Si stdout supera `indexThresholdBytes` se indexa automáticamente como `out:<language>:<epoch>`. |
| `pi_ctx_execute_file` | `path`, `language`, `code` | Pasa el contenido de un archivo del proyecto al script mediante la variable de entorno `PI_CTX_FILE`, sin que el archivo entre al prompt. Mismo manejo de stdout que `pi_ctx_execute`. |
| `pi_ctx_batch_execute` | `commands` (strings o `{ label?, command }`), opcional `queries`, `concurrency` | Ejecuta comandos shell etiquetados en paralelo (cada uno sujeto a las mismas reglas de enrutamiento), indexa cada salida no vacía, trunca la salida visible y responde `queries` en la misma llamada. |
| `pi_ctx_index` | `content`, opcional `source` | Divide markdown o texto plano en chunks y los indexa en el store FTS5 bajo `source` (por defecto `index:<epoch>`). Reusar un `source` agrega chunks y puede duplicar contenido; usa uno nuevo para separar o reemplazar. |
| `pi_ctx_search` | `queries` (string o arreglo), opcional `source`, `sort` (`relevance`\|`timeline`), `session` (`current` o un id), `mode` (`and`\|`or`) | Búsqueda unificada sobre contenido indexado y eventos de sesión capturados; un hit por línea, con eventos etiquetados por sesión y fecha. |
| `pi_ctx_fetch_and_index` | `url` o `requests` (`{ url, source? }[]`), opcional `source`, `ttl`, `concurrency` | Descarga páginas, convierte HTML a markdown (escrito a mano, cero dependencias), cachea por URL durante `ttl` horas (por defecto `fetchTtlHours`), indexa el texto completo y devuelve una vista previa corta por `source`. |
| `pi_ctx_stats` | ninguno | Reporta chunks, bytes, sources, eventos, sesiones y el directorio de datos. |
| `pi_ctx_doctor` | ninguno | Chequeos de solo lectura: ping a `node:sqlite`, escritura del directorio de datos, runtimes detectados y aviso si queda `mcpServers["open-context-mode"]` en `mcp.json`. Nunca modifica `mcp.json`. |
| `pi_ctx_purge` | `scope` (`source`\|`project`\|`all`), opcional `target`, `confirm: true` | Limpieza destructiva de contenido y eventos. Requiere `confirm: true`; `target` es obligatorio para `scope: "source"`. |

`pi_ctx_index` y `pi_ctx_purge` usan `executionMode: "sequential"` para que sus escrituras al store no compitan con otras tool calls del mismo turno.

Las URLs de `pi_ctx_fetch_and_index` las provee quien llama; el esquema previsto es HTTP(S) y la descarga no está endurecida contra SSRF.

## Comandos

| Comando | Descripción |
|---|---|
| `/pi-ctx-doctor` | Ejecuta los mismos chequeos de solo lectura que `pi_ctx_doctor`: ping al store `node:sqlite`, escritura del directorio de datos, runtimes del sandbox y una entrada vieja `mcpServers["open-context-mode"]` en `mcp.json` (solo aviso). |
| `/pi-ctx-stats` | Muestra chunks, bytes, sources, eventos, sesiones y el directorio de datos. |

No hay comando slash para purgar; `pi_ctx_purge` sigue siendo solo para el modelo con su guarda `confirm: true`.

## Configuración

Los datos viven bajo `<agent dir>/pi-context-mode/`, por defecto `~/.pi/agent/pi-context-mode/` (Pi define `PI_CODING_AGENT_DIR` cuando usas `--agent-dir`). Puedes cambiar la ubicación con `PI_CONTEXT_MODE_DIR`. El directorio contiene `store.db` (SQLite con WAL y FTS5), `cache/` para páginas descargadas y un `config.json` opcional. `config.json` **nunca se crea automáticamente**; si no existe o está mal formado se usan los valores por defecto.

```json
{
  "enabled": true,
  "dataDir": "/ruta/absoluta/opcional",
  "routing": { "curl": true, "wget": true, "largeRead": true, "shellFetch": true },
  "compressThresholdBytes": 8192,
  "indexThresholdBytes": 5120,
  "maxOutputBytes": 30000,
  "fetchTtlHours": 24,
  "sandboxTimeoutMs": 30000
}
```

| Clave | Default | Significado |
|---|---|---|
| `enabled` | `true` | `false` no registra herramientas, comandos ni hooks (igual que `PI_CONTEXT_MODE_DISABLED=1`) |
| `dataDir` | `<agent dir>/pi-context-mode` | Directorio de datos absoluto; `PI_CONTEXT_MODE_DIR` tiene prioridad |
| `routing.curl`, `routing.wget` | `true` | Bloquea `bash curl`/`wget` sin `-o`/`-O` |
| `routing.largeRead` | `true` | Bloquea `read` sin límite de archivos de más de 1 MB |
| `routing.shellFetch` | `true` | Bloquea `fetch(`/`requests.` inline en one-liners de `bash` con node/python |
| `compressThresholdBytes` | `8192` | Tamaño mínimo de un resultado JSON para compactarlo |
| `indexThresholdBytes` | `5120` | Si stdout de `pi_ctx_execute` supera esto, se indexa automáticamente |
| `maxOutputBytes` | `30000` | Límite de truncado visible de stdout/errores para `pi_ctx_execute`, `pi_ctx_execute_file` y `pi_ctx_batch_execute` |
| `fetchTtlHours` | `24` | TTL del caché en disco de `pi_ctx_fetch_and_index` |
| `sandboxTimeoutMs` | `30000` | Timeout por defecto del subproceso del sandbox |

### Variables de entorno

- `PI_CONTEXT_MODE_DIR` — mueve el directorio de datos (y el `config.json`).
- `PI_CONTEXT_MODE_DISABLED=1` — interruptor de apagado; el entry no registra nada ni abre el store.
- `PI_CONTEXT_MODE_DEBUG=1` — escribe errores del fail-safe en stderr.
- `PI_CODING_AGENT_DIR` — override del directorio de configuración de Pi; determina el `<agent dir>` por defecto (Pi lo define con `--agent-dir`).

## Compatibilidad y no interferencia

- **Sin MCP.** Todas las herramientas son nativas de Pi; no hay servidor MCP, ni entrada en `mcp.json`, ni salto de protocolo extra.
- **Una entrada MCP vieja nunca se borra sola.** Si `~/.pi/agent/mcp.json` todavía tiene `mcpServers["open-context-mode"]` de una configuración anterior, `pi_ctx_doctor` y `/pi-ctx-doctor` lo reportan como aviso; la extensión solo lee `mcp.json` y nunca lo escribe. Borra la entrada a mano (ver [docs/install.md](https://github.com/zademy/pi-context-mode/blob/main/docs/install.md)).
- **Convive con otras extensiones.** Los handlers de `tool_result` encadenan como middleware en orden de carga; esta extensión devuelve un patch parcial `{ content }` solo cuando compactó algo y `undefined` en caso contrario, así sobreviven los cambios de otras extensiones. Si el patch de otra extensión ya convirtió un JSON gigante en texto no JSON, no se vuelve a parsear. `before_agent_start` solo define su propia clave `sections["pi-context-mode"]`, preservando las demás secciones.
- **Nunca reemplaza la compactación de Pi.** `session_before_compact` es solo observación; la extensión nunca devuelve `compaction` ni `{ cancel: true }`. El resumen de continuidad es un mensaje custom adicional no visible, entregado en el siguiente turno.
- **Diagnósticos acotados y de solo lectura.** `pi_ctx_doctor` y `/pi-ctx-doctor` nunca crean ni modifican archivos. Los datos quedan en el directorio configurado; las filas por proyecto se identifican por el directorio del proyecto en SQLite.

## Desarrollo

Las pruebas corren directamente sobre Node 26 (type stripping de TypeScript, sin build):

```bash
npm test            # node --import ./tests/support/host-stub.mjs --test tests/
node --test tests/  # también funciona: extension.test.ts importa el stub del host
```

El preload `host-stub.mjs` resuelve `typebox` y `@earendil-works/pi-coding-agent` solo para tests; el código de producción toma ambos del host de Pi.

La verificación live ejecuta un binario `pi` real en un `--agent-dir` temporal y copia `auth.json`/`models.json` en modo lectura; nunca modifica `~/.pi/agent`:

```bash
bash scripts/live-check.sh
```

Comprueba (a) el redirect bloqueado de `bash curl`, (b) `pi_ctx_execute` devolviendo `42`, (c) un JSON grande de `bash` llegando compactado con referencia a `pi_ctx_search`, (d) una sesión de dos turnos registrando una fila de evento `compaction` en `store.db`, y (e) coexistencia con `tests/live/coexist-extension.ts` (sobreviven el sufijo `[coexist]` en resultados y la sección `other-ext` del prompt). Imprime PASS/FAIL por check y sale con error si alguno falla. Las llamadas al modelo requieren auth del proveedor; usa `--provider`/`--model` para sobrescribir los defaults de las settings copiadas o `--reuse-auth[=DIR]` para elegir el agent dir de origen.

## Desinstalación

```bash
pi remove npm:@zademy/pi-context-mode   # si lo instalaste desde npm
pi remove git:github.com/zademy/pi-context-mode  # si lo instalaste desde GitHub
```

Si instalaste manualmente, quita la ruta de `extensions/index.ts` del arreglo `extensions` de tu `settings.json`. Opcionalmente elimina los datos con:

```bash
rm -rf "$HOME/.pi/agent/pi-context-mode"
```

No hace falta limpiar `mcp.json`: esta extensión nunca agregó una entrada. Para deshabilitarla temporalmente sin desinstalar, exporta `PI_CONTEXT_MODE_DISABLED=1` antes de iniciar Pi o pon `"enabled": false` en `~/.pi/agent/pi-context-mode/config.json`. Más pasos en [docs/install.md](https://github.com/zademy/pi-context-mode/blob/main/docs/install.md).

## Licencia

[MIT](https://github.com/zademy/pi-context-mode/blob/main/LICENSE)
