Read in English: [README.md](README.md)

# BrainAI

Memoria compartida para tus asistentes de IA. De código abierto, en tu ordenador o en tu propio servidor.

Cuéntale algo a un asistente y otro podrá usarlo más tarde para responderte. BrainAI guarda **datos** cortos (decisiones,
estados, hojas de ruta, tu perfil) y **páginas** largas (qué es un proyecto, cómo funciona, por qué se construyó así)
en un único sitio al que se conectan Claude Code, Codex, Cursor, OpenCode, Gemini CLI (aún sin probar) y la app de escritorio de Claude,
y tiene un panel donde ves y corriges todo. ChatGPT, Claude en la web y Grok también pueden usarlo, cuando BrainAI
tiene una dirección de internet (más en "¿Dónde va a vivir?").

Está pensado para una sola persona. No hay cuentas que compartir ni servicio en la nube: tus recuerdos viven en un
único archivo SQLite, en una máquina que es tuya.

## Así funciona

```text
Lunes, en Claude Code
  Tú:      Recuerda que hemos elegido Postgres para el proyecto casa, porque necesitamos transacciones.
  Claude:  Guardado en BrainAI: casa usa Postgres, por las transacciones.

Martes, en Codex o Cursor
  Tú:      ¿Qué base de datos usa casa?
  Codex:   Postgres. Lo decidiste el lunes, por las transacciones (de tu BrainAI, proyecto casa).
```

Los dos asistentes no hablan entre sí. Ambos leen y escriben la misma memoria. Las apps de tu ordenador se conectan
directamente a la app de escritorio de BrainAI. ChatGPT, Claude en la web y Grok se ejecutan en los ordenadores de
OpenAI, Anthropic y xAI, así que solo pueden llegar a BrainAI cuando tiene una dirección de internet: *Acceso desde el
móvil y la web* en el Mac (solo mientras el Mac está encendido y despierto), o BrainAI en un servidor.

**Compruébalo tú mismo.**

- **Responder desde la memoria:** un modelo responde cada pregunta con lo que devuelve la búsqueda de BrainAI y otro
  la califica, con los protocolos publicados. LongMemEval (500 preguntas): **79,8%** con gpt-4o, frente al 71,2% de
  Zep, una memoria en grafo. LoCoMo (1.540 preguntas): **77,1%** con gpt-4o-mini, frente al 68,4% de Mem0 con su grafo
  y el 66,0% de Zep. Los números de los demás salen de sus propios artículos; cómo se ejecutó, las cifras por tipo, lo
  que no ayudó y cada respuesta están en [docs/es/BENCHMARK.md](docs/es/BENCHMARK.md).
- **El ciclo completo con asistentes reales** (guardar, sustituir, olvidar y responder; 10 escenarios, 3 ejecuciones
  cada uno): Claude Code superó 9 de los 10 en todas las ejecuciones, y Codex 5 de 10. El principal problema abierto:
  un asistente aún puede mezclar su propia sugerencia en un dato marcado como tuyo. Todos los fallos están en
  [docs/es/LIFECYCLE-EVAL.md](docs/es/LIFECYCLE-EVAL.md).
- [docs/es/REPRODUCE.md](docs/es/REPRODUCE.md) tiene los comandos para comprobar cada afirmación. Cómo se compara
  BrainAI con Mem0, Hindsight y Basic Memory, y en qué va por detrás: [docs/es/COMPARISON.md](docs/es/COMPARISON.md).

> **Una versión temprana.** BrainAI gestiona a diario la memoria de una persona y se ensayó desde una instalación
> limpia, pero es joven.

![La página Proyectos: el siguiente paso de cada proyecto, lo que espera tu respuesta y dónde lo dejaste](docs/images/projects.png)

## ¿Dónde va a vivir?

BrainAI es un programa pequeño con un único archivo de base de datos. Elige dónde se ejecuta; puedes empezar en tu
ordenador y pasar más adelante a un servidor sin perder ningún recuerdo.

| | Te conviene si | Necesitas | Guía |
|---|---|---|---|
| **Tu ordenador** | Quieres probarlo, o usarlo desde las apps de un solo ordenador | Un Mac con Apple silicon, o Windows 10/11 (x64) | `docs/es/DESKTOP.md` |
| **Un servidor en casa** | Quieres todos los asistentes, en la web y en el móvil, siempre disponibles | Una máquina Linux que se quede encendida, Docker, un dominio en Cloudflare | [Inicio rápido](#en-un-servidor-inicio-rápido) más abajo, `docs/es/RUNBOOK.md` |
| **Un servidor en la nube** | Lo mismo, sin una máquina en casa | Un pequeño servidor Linux alquilado, Docker, un dominio en Cloudflare | `docs/es/CLOUD.md` |

- **Tu ordenador:** la app ejecuta BrainAI sin servidor, sin dominio y sin contraseña, y conecta Claude Code,
  Codex, OpenCode, Cursor, Gemini CLI (aún sin probar) y la app de escritorio de Claude con un clic cada uno (con
  recordatorios para guardar donde la herramienta lo permite). *Acceso desde el móvil y la web* añade una dirección
  pública (con Tailscale, o con tu propio dominio en Cloudflare) mientras el Mac está encendido. La app para Mac
  ocupa unos 281 MiB: no incluye los modelos de búsqueda. En el primer arranque te sugiere modelos para tu ordenador
  y descarga los que elijas (cámbialos después en Ajustes › Búsqueda). Te avisa cuando hay una versión nueva y se
  actualiza cuando tú se lo dices.

  **Consigue la app** en la [última versión](https://github.com/jsr1292/brainai/releases/latest):
  - **Mac (Apple silicon):** abre el `.dmg` y arrastra BrainAI a Aplicaciones.
  - **Windows 10/11:** ejecuta el `…-setup.exe`. Windows pregunta una vez por un editor desconocido: **Más
    información › Ejecutar de todas formas**. O, en PowerShell, una línea que antes comprueba la descarga:
    `irm https://github.com/jsr1292/brainai/releases/latest/download/install-app.ps1 | iex`
- **Un servidor** mantiene BrainAI accesible todo el tiempo. *Pasar a un servidor*, en la app, lleva allí todos tus
  recuerdos (`docs/es/RUNBOOK.md`, "Pasar desde la app").

## Qué obtienes

- **Todos los asistentes, una sola memoria.** Claude Code, Codex, Cursor, OpenCode, Gemini CLI (aún sin probar) y la app de escritorio
  de Claude en tu ordenador; ChatGPT, Claude en la web y Grok (web y móvil) cuando BrainAI tiene una dirección de
  internet. Cada uno tiene su propia conexión (inicio de sesión OAuth, o un archivo de clave para la app de escritorio de Claude) y tú decides qué puede hacer.
- **Un plugin de una sola instalación para Claude Code:** `claude plugin marketplace add jsr1292/brainai`, y después
  `claude plugin install brainai@brainai-plugins` (`docs/es/CLIENTS.md`, "Instalar como plugin").
- **Recuperación por significado,** en varios idiomas, con un resumen por proyecto: sus estados, decisiones, hoja de
  ruta y páginas en una sola llamada. Un pequeño modelo local reordena las primeras coincidencias de cada búsqueda
  para que la mejor respuesta salga primero. Lo bien que encuentra las cosas, y si el ciclo completo funciona con
  asistentes reales, se mide y se publica (`docs/es/BENCHMARK.md`, `docs/es/LIFECYCLE-EVAL.md`,
  `docs/es/REPRODUCE.md`).
- **Datos que dicen cuánto duran y de dónde vienen.** Un asistente puede marcar un dato como válido hasta una fecha
  (un plazo, una versión, quién tiene un trabajo): así todos los asistentes ven cuándo ha pasado su fecha, y los datos con fecha desde hoy hasta dentro de 14 días aparecen como «Próximas fechas» en `whats_left`, `project_brief` y en el panel. Cada dato
  puede indicar si lo dijiste tú o lo dedujo un asistente, y quién lo anotó. Un asistente que dice que tú dijiste
  algo tiene que citar tus palabras, y la etiqueta cubre solo esa cita; sin ella, el dato se guarda como deducción
  propia. A veces los asistentes siguen escribiendo su sugerencia dentro del mismo dato (`docs/es/LIFECYCLE-EVAL.md`,
  S3).
- **Tú apruebas lo que importa.** Los cambios en tu perfil, y los recuerdos que parecen instrucciones para un
  asistente, esperan tu respuesta en una única Bandeja, agrupados y con Deshacer. Lo que borras se queda borrado: un
  asistente que lo vuelve a guardar, con las mismas palabras o con otras parecidas, queda retenido a la espera de tu
  aprobación. Una reformulación profunda aún puede colarse (límites medidos en `docs/es/SECURITY.md`). Las contraseñas
  y las claves se rechazan.
- **Ves y controlas lo que hacen los asistentes.** Actividad enumera lo que cada asistente guardó, cambió o borró, con
  Deshacer en cada dato. "El guardado espera mi aprobación" retiene el guardado de un asistente hasta que lo
  apruebes; "Pausar el guardado de todos los asistentes" lo detiene en todos.
- **Nada se pierde al acabar una sesión.** Recordatorios de guardado para Claude Code, Codex y Cursor, y una habilidad
  de cosecha: un asistente envía en un solo lote lo que decidió una sesión, y el lote espera en tu Bandeja hasta que
  lo apruebes.
- **Una memoria que se mantiene ordenada.** Pide a un asistente que ordene un proyecto: propone fusionar, sustituir o
  pasar decisiones antiguas a la página del proyecto, y tú apruebas cada una. Las sugerencias de orden señalan lo que
  está obsoleto, duplicado o pasado de fecha. Cuando dos datos no pueden ser ciertos a la vez, eliges el que es
  correcto.
- **Enlaces entre datos.** Un asistente puede anotar que un dato bloquea a otro, forma parte de él o dice lo mismo, y
  después seguir esos enlaces para responder qué depende de qué. La página de cada dato muestra sus enlaces en
  Relacionados, cada uno con Quitar. Un enlace que el asistente solo sospecha espera en tu Bandeja.
- **Trae lo que ya tienes.** Pega lo que ChatGPT, Claude o Gemini recuerdan de ti y marca lo que quieres conservar,
  deja que un asistente de programación proponga datos a partir de las carpetas de tus proyectos, o añade un archivo
  Markdown como página.
- **Subproyectos.** Un proyecto puede tener subproyectos, escritos como una ruta de hasta 3 niveles: `conciliaciones`,
  `conciliaciones/grupo-x`, `conciliaciones/grupo-x/sucursal-1`. Un subproyecto necesita que exista antes su proyecto
  padre. Su informe incluye además las decisiones y páginas de sus ancestros, las más cercanas primero y cada una con su
  origen; si dos reglas difieren, gana la del proyecto más cercano. Una conexión de solo lectura con permiso sobre un
  proyecto también lee sus subproyectos (nunca sus padres), y mover o renombrar un padre mueve todo su árbol. Para
  renombrar un proyecto o moverlo bajo otro, ábrelo y usa Gestionar › Mover o renombrar; sus subproyectos se mueven con
  él y el nombre anterior sigue funcionando.
- **El panel:** proyectos y sus páginas, una revisión semanal de lo que se movió, el estado de la memoria,
  imágenes y diagramas en las páginas, en un ordenador o en un móvil.
- **Debates:** haz la misma pregunta a varios asistentes y deja que se respondan entre sí por rondas.
- **Habilidades compartidas:** comparte una habilidad desde un ordenador y tus otros asistentes podrán cargarla.
- **Copias de seguridad que salen de casa:** instantáneas nocturnas a tus otros discos, una exportación nocturna en
  Markdown a git y una copia semanal cifrada en la nube. En la app, Hacer copia ahora y una segunda carpeta a tu
  elección. Un simulacro de restauración con script restaura cada tipo de copia en una máquina limpia y comprueba los
  datos, las páginas, las imágenes, el historial y la búsqueda: `npm run drill:restore`, con los resultados en
  `docs/es/RESTORE-DRILL.md`.
- **Puedes irte cuando quieras, con todo:** una carpeta guardada con todos tus recuerdos, legible y lista para volver
  a traerla.

## Un vistazo

Las capturas muestran una memoria de ejemplo con proyectos inventados (`npm run demo:seed`, más abajo).

| | |
|---|---|
| ![Una página de proyecto con un diagrama dibujado a partir de texto](docs/images/page.png) | ![La revisión de la semana: qué se movió, qué se decidió y qué espera tu respuesta](docs/images/week.png) |
| **Las páginas** guardan qué es un proyecto y cómo funciona, con diagramas dibujados a partir de texto. | **La semana** muestra qué se movió en cada hoja de ruta, qué se decidió y qué asistente lo hizo. |
| ![La Bandeja: todo lo que espera tu respuesta, agrupado](docs/images/inbox.png) | ![Actividad: lo que cada asistente guardó o cambió, con Deshacer](docs/images/activity.png) |
| **La Bandeja** reúne lo que espera tu respuesta, agrupado: aprobaciones, sesiones cosechadas, propuestas de orden, desacuerdos. | **Actividad** muestra lo que cada asistente guardó o cambió, día a día, con Deshacer. |
| ![El grafo de proyectos, agrupados por área](docs/images/graph.png) | ![Conectar un asistente: la dirección, el texto de configuración y una comprobación en vivo](docs/images/connect.png) |
| **El grafo** coloca cada proyecto en su área, con los hilos que los unen. | **Conectar una app** lleva unos pocos pasos, y la página muestra si ha funcionado. |

![El panel en un móvil](docs/images/phone.png)

## En un servidor: inicio rápido

Necesitas un servidor Linux (x86_64 o arm64, con unos 1,5 GB de memoria para la app) con Docker, y un dominio en
Cloudflare. `docs/es/RUNBOOK.md` explica cada paso al detalle, incluidas las copias de seguridad y la monitorización.

1. **Deja que tu usuario ejecute Docker** (los scripts de copia nocturna lo llaman sin sudo), y después cierra la
   sesión y vuelve a entrar:
   ```bash
   sudo usermod -aG docker $USER
   ```
2. **Crea un túnel de Cloudflare** en el panel de Cloudflare (Networking › Tunnels). Copia su token, la cadena larga
   que empieza por `eyJ`, y añade una ruta (aplicación publicada) de `memory.<tu dominio>` a `http://app:3000`.
   El túnel es la única entrada: no se publica ningún puerto.
3. **Consigue BrainAI y rellena `.env`:**
   ```bash
   git clone https://github.com/jsr1292/brainai.git ~/memory && cd ~/memory
   mkdir -p data backups overlay
   cp .env.example .env        # set PUBLIC_URL, TUNNEL_TOKEN, and PUID / PGID (the output of `id -u` / `id -g`)
   ```
4. **Arráncalo.** La primera compilación descarga los modelos de búsqueda, así que tarda unos minutos:
   ```bash
   docker compose up -d --build
   ```
5. **Crea tu acceso:** una contraseña y después una app de autenticación (muestra un código QR):
   ```bash
   docker compose exec app node dist/cli.js set-password
   docker compose exec app node dist/cli.js setup-totp
   ```
6. **Abre `https://memory.<tu dominio>`** e inicia sesión. La primera pantalla te lleva a conectar tu primer
   asistente.

## Conectar tus apps

Abre **Ajustes › Configurar una app** y elige una: cada app tiene su propia página con la dirección que debes añadir,
el texto que debes pegar en sus instrucciones y una línea que indica cuándo funciona. Claude y las apps de tu
ordenador pueden conectarse directamente. ChatGPT, Grok y Codex necesitan antes un clic, **Permitir que … inicie
sesión**, en su página; si una app sigue rechazada, la dirección que intentó usar aparece ahí con un botón Permitir.
`docs/es/CLIENTS.md` tiene los detalles de cada app.

## Actualizar

```bash
cd ~/memory && git pull && docker compose up -d --build
```

Antes de cualquier cambio en la base de datos, BrainAI la copia en `data/pre-migrate/`. Ajustes › Copias de seguridad
muestra la versión que usas, y `CHANGELOG.md` dice qué cambió y si necesitas hacer algo. Si cambió el texto de
configuración de una app, Ajustes te dice qué apps hay que actualizar.

## Dejar BrainAI

Ajustes › **Guardar una copia de todo** guarda tus recuerdos cuando quieras. En la app crea una carpeta en
Documentos. En un servidor, el panel te pide el código de tu app de autenticación y lo descarga como `.tar.gz`. La
carpeta contiene un archivo que BrainAI puede volver a leer, cada página y cada dato en Markdown, y un README. No está
cifrada: mantenla en privado.

- **La app:** Ajustes › **Quitar BrainAI**. Primero guarda una copia y se detiene si eso falla. Después desactiva el
  acceso remoto, desconecta tus herramientas de programación, borra sus propios datos y se elimina. La carpeta
  guardada se queda.
- **Un servidor:** `scripts/remove.sh` en la carpeta de BrainAI. Guarda una copia en tu carpeta personal, enumera lo
  que va a eliminar y espera hasta que escribas `remove`. Las copias fuera del servidor (Google Drive, otros discos)
  se conservan salvo que digas que sí a cada una.
- **Volver:** en una instalación nueva, la bienvenida de la app ofrece **Tengo una carpeta de BrainAI guardada**. En un
  servidor, ejecuta `docker compose run --rm app node dist/cli.js restore data/<file>` (`docs/es/RUNBOOK.md`).

Hay cosas que BrainAI no puede quitar por ti, como los conectores de Claude, ChatGPT y Grok en la web. La eliminación
termina con una lista de comprobación de esos conectores, y el README de la carpeta guardada la conserva.

## Tus propios ajustes: el overlay

Todo lo personal vive en `overlay/`, que nunca se sube a git ni lo toca una actualización. Parte de
`overlay.example/`:

- `setup.json` añade tus propias líneas al texto de configuración que recibe cada app. `extra` admite una app
  (`claude`, `chatgpt`, `grok`, `grok-build`, `claude-code`, `codex`, `opencode`) o `coding` (todas las herramientas de
  programación) y una lista de líneas. Cuando cambies tus líneas, sube `version` por encima del número de configuración integrado actual (las apps informan del mayor de los dos). Ajustes muestra qué apps siguen con el
  texto antiguo.
- `scripts.env` contiene los ajustes de los scripts nocturnos: adónde se copian las copias de seguridad y el nombre
  que aparece en los commits de la exportación.

## Documentación

- `docs/es/RUNBOOK.md`: instalar, ejecutar, hacer copias, restaurar y actualizar.
- `docs/es/CLIENTS.md`: conectar cada app.
- `docs/es/DESKTOP.md`: la app de escritorio (Mac, y Windows 10/11, más reciente y menos probado que la app para Mac): conectar tus herramientas, acceso desde el
  móvil y la web, pasar a un servidor.
- `docs/es/CLOUD.md`: ejecutar BrainAI en un servidor alquilado.
- `docs/es/IMPORT.md`: traer lo que ya tienes.
- `docs/es/KEEPER.md`: una ejecución semanal programada en Claude que mantiene al día páginas, estados y palabras de búsqueda.
- `docs/es/ARCHITECTURE.md`: cómo está construido.
- `docs/es/BENCHMARK.md`: lo bien que la recuperación encuentra las cosas, medido en LoCoMo y LongMemEval.
- `docs/es/LIFECYCLE-EVAL.md`: el ciclo completo de la memoria con asistentes reales, fallos incluidos.
- `docs/es/REPRODUCE.md`: cada afirmación anterior con el comando que la comprueba, para ejecutarlo en tu propio
  ordenador.
- `SECURITY.es.md`: cómo se mantiene seguro y cómo informar de un problema.

## Desarrollo

Node 22 o superior.

```bash
npm ci
npm run typecheck
npm test
npm run model        # once: downloads the search models into ./models (about 275 MB)
PUBLIC_URL=http://localhost:3000 npm run dev
```

Para curiosear con datos de ejemplo en lugar de los tuyos, genera una carpeta nueva y arranca el servidor sobre ella:

```bash
npm run demo:seed -- ./demo-data
DATA_DIR=./demo-data PUBLIC_URL=http://localhost:3000 npm run dev
```

Inicia sesión con la contraseña `try-brainai-demo` y el código de `npm run demo:code`. Ese acceso es público: usa la
carpeta de demostración solo para los datos de ejemplo, nunca para tus propios recuerdos. La semana de ejemplo se
fecha a partir del día en que la generas, así que borra la carpeta y genérala de nuevo para tener una reciente.

### Publicar versiones

Las versiones se publican desde una copia de trabajo privada:

```bash
PUBLISH_NAME=… PUBLISH_EMAIL=… scripts/publish/release.sh <denylist> <public-repo-url> <version> [--dry-run]
```

Comprueba el HEAD confirmado con la puerta de publicación (`scripts/publish/check-public-tree.sh`, pruebas incluidas)
y solo entonces lo sube al repositorio público como un único commit y etiqueta, con autoría
`PUBLISH_NAME <PUBLISH_EMAIL>`. Escribe y confirma antes la entrada de `CHANGELOG.md` de esa versión.

## Seguridad

Los límites de confianza, los controles y la revisión adversaria del propio autor (no es una auditoría independiente)
están en [`docs/es/SECURITY.md`](docs/es/SECURITY.md); cómo informar de un problema está en `SECURITY.es.md`.

## Licencia

MIT. Consulta `LICENSE`.

Los modelos de búsqueda no forman parte de esa licencia. EmbeddingGemma (el modelo de búsqueda por defecto) se ofrece
bajo los Términos de uso de Gemma, que están en ai.google.dev/gemma/terms, y está sujeto a ellos: consulta
`licenses/GEMMA-NOTICE.txt`. Los otros modelos son multilingual-e5-small (MIT) y mmarco-mMiniLMv2 (Apache-2.0).
