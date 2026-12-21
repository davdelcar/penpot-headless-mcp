# Penpot MCP headless

Gateway MCP para un Penpot autoalojado que permite a un agente trabajar con Penpot **sin tener una pestaña del navegador abierta**. Delante del [MCP oficial de Penpot](https://github.com/penpot/penpot/tree/develop/mcp) pone un Chromium headless que carga el editor real y conecta el plugin MCP oficial. Las herramientas son las del servidor oficial (`execute_code`, `export_shape`…) y se ejecutan con la API oficial del plugin.

Probado con Penpot **2.18.1** y **2.20.0**.

## Qué añade al MCP oficial

Comparado con el MCP oficial de Penpot 2.20.0:

| Mejora | MCP oficial 2.20 |
|---|---|
| **Sin pestaña visible.** Chromium headless abre el archivo y pulsa *Conectar* en el menú MCP del editor, como haría una persona. No modifica el estado interno de la app. | Hay que tener el archivo abierto en el navegador y conectar el plugin a mano. |
| **Penpot bajo demanda.** `initialize`, `tools/list`, `/health` y `headless_status` responden sin arrancar Docker ni el navegador; las definiciones de las herramientas se sirven desde `tools-cache.json`. La primera llamada que lo necesita arranca los contenedores y el editor. | El servidor y Penpot tienen que estar siempre en marcha. |
| **Apagado automático a las 24 h.** El plazo empieza al arrancar y no se renueva con cada llamada. Al vencer, espera a que termine la operación en curso, guarda y apaga Chromium y los contenedores sin borrar volúmenes. El gateway sigue escuchando para volver a arrancarlos. | No existe. |
| **Errores marcados como errores.** Cuando una herramienta falla, el servidor oficial devuelve el texto `Tool execution failed: …` sin activar `isError`. El gateway sí activa `isError`, para que el agente no tome un fallo por un éxito. | Sin cambios en 2.20: sigue sin activar `isError`. |
| **Las escrituras nunca se repiten.** Las operaciones se ejecutan de una en una. Una escritura nunca se reintenta, ni siquiera si se cae la conexión con el servidor oficial. Solo se reintenta la consulta de solo lectura que comprueba que el editor está listo. Si un error llega después de cambios parciales, primero se espera a que se guarden. | Sin cola entre clientes; el reintento depende de cada cliente. |
| **Recuperación automática.** Mientras dura el plazo de 24 h, un watchdog comprueba la conexión cada 20 s. Si se cae Chromium o el contenedor MCP, vuelve a abrir el mismo documento. | No aplica. |
| **Sesión sin contraseña.** `bootstrap.py` crea una sesión de navegador propia a partir de tu clave MCP personal: comprueba la clave, su perfil y su caducidad en la base de datos. No toca tu contraseña ni guarda la clave maestra del servidor. | No aplica. |
| **Renderizador estable en el navegador headless.** Con el renderizador WASM de Penpot 2.20, `text.resize()` deja `waitForLayoutUpdate` sin terminar en Chromium headless y la herramienta acaba por timeout. El gateway usa el renderizador SVG solo en su navegador; la preferencia guardada en el perfil no cambia. | Se cuelga hasta el timeout. |
| **`execute_code` atómico para formas nuevas.** Si el código falla a medias, el gateway borra las formas de primer nivel que ese código había creado y lo indica en el error. Los cambios a formas que ya existían se conservan. Se desactiva con `"atomicExecute": false` en la configuración. | Las formas creadas antes del error se quedan en el archivo. |
| **Aviso del fallo de layout de 2.20.** En Penpot 2.20, un board con flex, `alignItems: "stretch"` y alto automático ignora el alto de los hijos con alto automático y se queda en 0 (o en el alto del hijo fijo). Tras cada `execute_code` el gateway busca boards así y devuelve un aviso con la solución: `alignItems: "start"` o tamaños fijos. | El board se colapsa sin avisar. |
| **Notas y pistas para el agente.** `high_level_overview` añade notas sobre limitaciones reales de 2.20 que la documentación del MCP no recoge: los grosores de borde por lado (`strokeWidthTop`…) fallan con `object is not extensible`, los boards recortan su contenido y conviene crear en el equipo del documento activo. Ese error de bordes además lleva una pista con la alternativa. | La documentación anuncia bordes por lado que no funcionan. |
| **Enlaces públicos.** `headless_status` incluye el equipo del documento y un enlace para abrirlo en el navegador con la URL pública (`publicUri`), no con `localhost`. Las URLs locales que devuelven las herramientas también se reescriben a la pública. | `penpot.location` devuelve la URL interna del navegador del plugin. |
| **Indicador de agente trabajando.** `GET /activity` (sin clave) dice si el agente está trabajando, con qué herramienta y en qué archivo. `GET /activity.js` es un script que, inyectado en Penpot, muestra un marco violeta animado y un aviso «Un agente está editando este archivo» a quien tenga abierto ese archivo, «Un agente está trabajando en «…»» si es otro, y «Cambios del agente guardados» al terminar. Respeta `prefers-reduced-motion`. | No existe. |
| **Herramientas de control.** `headless_start`, `headless_stop`, `headless_status`, `headless_open_file` (UUID de archivo y, opcionalmente, de página) y `headless_restart`. | — |
| **Aislado de producción.** Lanza un MCP oficial aparte, en modo `--multi-user` y sin REPL. Su URL solo se inyecta en el contexto del navegador headless, así que los usuarios normales siguen usando el MCP de siempre. Todos los puertos escuchan en `127.0.0.1`. | — |

### Lo que ya trae Penpot 2.20 (y antes hacía este gateway)

- **Esperar al guardado:** `execute_code` ya no devuelve éxito hasta que Penpot ha guardado los cambios. El gateway sigue esperando también en `export_shape`, al cambiar de archivo, al reiniciar y al apagar. Con `execute_code` la espera es doble, pero no causa ningún problema.
- **Abrir otros archivos:** ahora existe `penpotMgmt.openFile(fileId)` dentro de `execute_code`. `headless_open_file` se mantiene porque además guarda el documento activo, que se vuelve a abrir tras un reinicio o un fallo.
- **Varias sesiones:** el MCP oficial admite ahora varias sesiones de navegador (`sessionId`). El gateway usa una sola sesión headless; todos sus clientes comparten el documento activo.

## Arquitectura

```
cliente MCP → gateway :4405 → MCP oficial :4406/:4407 → Chromium headless → Penpot
```

## Requisitos

- Penpot autoalojado con Docker Compose y el flag `enable-mcp`.
- Node 20+, Python 3.11+, Docker.
- Una clave MCP personal (Penpot → Tu cuenta → Integraciones → MCP Server).

## Instalación

```sh
npm ci
npx playwright install chromium

# Con Penpot en marcha:
PENPOT_MCP_TOKEN=... \
PENPOT_PUBLIC_URI=https://penpot.example.com \
PENPOT_COMPOSE_FILE=/ruta/a/penpot/docker-compose.yaml \
python3 bootstrap.py
```

Variables opcionales: `PENPOT_BACKEND_CONTAINER` (por defecto `penpot-penpot-backend-1`) y `PENPOT_HEADLESS_PORT` (por defecto `4405`).

**Penpot por HTTP (sin TLS):** el plugin MCP oficial necesita un contexto seguro (usa `crypto.randomUUID`), y el navegador solo lo da con HTTPS o con `localhost`. Si tu Penpot se sirve por `http://` en la red local, ejecuta `bootstrap.py` con `PENPOT_BROWSER_URI` apuntando al frontend local, por ejemplo `PENPOT_BROWSER_URI=http://localhost:9001`, y deja vacío `PENPOT_PUBLIC_URI` en el contenedor del frontend para que la app use la dirección con la que se abre. El gateway sirve desde esa dirección local los recursos que el backend devuelve con la dirección pública (imágenes, exportaciones).

**Penpot siempre encendido:** si no defines `PENPOT_COMPOSE_FILE`, el gateway no toca Docker. Penpot y el MCP oficial de `docker-compose.yaml` (puertos `4406`/`4407`) deben estar en marcha por su cuenta; el plazo de 24 h solo cierra Chromium, que se vuelve a abrir en la siguiente llamada. El servicio no necesita acceso a Docker, salvo `bootstrap.py`, que hace `docker exec` una vez.

`bootstrap.py` guarda la configuración y la sesión en `secrets/` con permisos `0600`. **No subas esa carpeta.** Para renovar una sesión caducada, para el servicio, vuelve a ejecutar `bootstrap.py` y arráncalo de nuevo.

Para iniciarlo como servicio de usuario, ajusta las rutas de `penpot-headless.service` y:

```sh
cp penpot-headless.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now penpot-headless.service
```

Los contenedores de Penpot deben tener `restart: "no"`. Así el gateway decide cuándo se encienden, y si el gateway se para, también se paran.

## Uso

En el cliente MCP, configura `http://127.0.0.1:4405/mcp` con la cabecera `Authorization: Bearer <tu clave MCP>`. También se acepta `?userToken=` en la URL.

Línea de comandos:

```sh
node ctl.mjs status | start | stop | tools | restart
node ctl.mjs open UUID_ARCHIVO [UUID_PAGINA]
node ctl.mjs execute script.js
```

### Indicador en el navegador

Para que las personas que usan Penpot vean cuándo trabaja el agente, sirve `/activity` y `/activity.js` desde el mismo dominio que Penpot e inyecta el script en su `index.html`. Con nginx:

```nginx
location = /headless-activity    { proxy_pass http://127.0.0.1:4405/activity; }
location = /headless-activity.js { proxy_pass http://127.0.0.1:4405/activity.js; }
location ~ ^/(index\.html)?$ {
    proxy_pass http://127.0.0.1:9001;
    proxy_set_header Accept-Encoding "";
    sub_filter '</head>' '<script defer src="/headless-activity.js"></script></head>';
    sub_filter_once on;
}
```

El script consulta `headless-activity` junto a su propia URL; se puede cambiar con `data-endpoint`. `/activity` solo expone si hay trabajo en curso, la herramienta y el nombre e id del archivo.

## Pruebas

```sh
npm test            # cola, ciclo bajo demanda, normalización de errores
npm run test:live   # contra un Penpot real: edición, exportación PNG, guardado,
                    # reinicio, cambio de documento, deshacer un fallo parcial,
                    # enlace público y /activity
node test/recovery.mjs  # reinicio de systemd, caída de Chromium y del MCP oficial
```

Las pruebas reales crean archivos cuyo nombre empieza por `Headless MCP`.

## Actualizar Penpot

Usa en `docker-compose.yaml` la misma versión que tu Penpot y vuelve a ejecutar `npm run test:live`. La conexión y la detección del guardado dependen de estos elementos de la interfaz: `[data-testid="mcp-btn"]`, `toolbar-mcp-dropdown-item` y `status-notification` (`saved-status` / `error-status`). Si cambian las herramientas oficiales, regenera `tools-cache.json` con el `listTools()` del servidor oficial.
