<p align="center"><img src="src-tauri/icons/128x128@2x.png" width="112" alt="Icono de Compuerta"></p>
<h1 align="center">Compuerta</h1>
<p align="center">Respalda tus bases Postgres y cópialas entre producción, dev y local, sin memorizar comandos.</p>

![Copia de producción a local en marcha, con su barra de progreso](docs/img/traspaso.png)

- **Tres acciones:** respaldar, restaurar un respaldo que ya tienes, o las dos seguidas.
- **Producción protegida:** la app no restaura en ella salvo que la desbloquees a propósito.
- **Cualquier base Postgres:** cada proyecto tiene sus entornos, con el host y el puerto que quieras.
- **Historial completo:** cada traspaso queda con su resultado y su registro.
- **Agentes con límites:** Claude Code puede consultar y probar scripts con los permisos que elijas, sin recibir las claves.

Las capturas usan datos inventados.

## Instalar

**1. Descarga Compuerta** desde la [última versión](https://github.com/JorgeLBJ/compuerta/releases/latest):

| Sistema | Archivo |
| --- | --- |
| Windows 10 u 11 | `Compuerta_…_x64-setup.exe` |
| macOS, Apple Silicon o Intel | `Compuerta_…_universal.dmg` |

**2. Instala las herramientas de Postgres** si no las tienes. Compuerta usa `pg_dump`, `pg_restore` y `psql`, en la misma versión principal que tu servidor más nuevo o en una posterior. Las busca sola; si no las encuentra, te deja elegir la carpeta.

- **Windows:** [instalador de PostgreSQL](https://www.postgresql.org/download/windows/); bastan las *Command Line Tools*.
- **macOS:** `brew install libpq`

**3. Permite que se abra la primera vez.** Los instaladores no están firmados, así que el sistema avisa:

- **Windows:** **Más información** y luego **Ejecutar de todas formas**.
- **macOS:** arrastra la app a Aplicaciones e intenta abrirla. Después ve a **Ajustes del Sistema → Privacidad y seguridad** y pulsa **Abrir de todos modos**.

La versión de macOS se compila y se prueba de forma automática, pero se ha usado menos que la de Windows.

## Primeros pasos

1. Pulsa **Agregar proyecto** y ponle nombre. Un proyecto agrupa los entornos de una misma base.
2. Agrega sus entornos. Con **Pegar URL o .env** se llenan los campos a partir de una URL `postgres://` o de las líneas de un `.env`.
3. Pulsa **Probar conexión** y guarda.
4. En **Traspaso**, elige la acción y revisa la lista *Antes de empezar*.

Para estrenarla, restaura en una base local que puedas perder.

Al cerrar la ventana, Compuerta sigue abierta junto al reloj (en macOS, en la barra de menú). Para cerrarla del todo, usa **Salir** en el menú de ese icono.

![Configuración de los entornos de un proyecto](docs/img/entornos.png)

### Dónde se guarda la clave

| Opción | Cuándo usarla |
| --- | --- |
| Credenciales de Windows o Llavero de macOS | Casi siempre. El sistema la guarda cifrada. |
| Archivo `.env` | Si tus servicios también la leen de ahí. Queda en texto plano. |
| Pedirla cada vez | Si prefieres no guardarla. |

Las claves nunca se escriben en la configuración, el historial ni los registros.

## Restaurar un respaldo

Los respaldos se guardan en `Compuerta/<proyecto>`, dentro de tu carpeta de usuario. Si ya tienes archivos `.dump` en otro lugar, cambia la carpeta con el lápiz y aparecerán en la lista.

![Lista de respaldos disponibles para restaurar](docs/img/restaurar.png)

| Opción | Qué hace |
| --- | --- |
| Incluir datos de las tablas de log | Sin marcar, las tablas que anotaste en **Editar tablas de log** se crean vacías. Así el respaldo pesa menos. |
| Conservar lo que solo existe en el destino | Restaura encima en vez de borrar la base y crearla de nuevo. |
| Procesos | Cuántas tareas se restauran a la vez. Solo cambia la velocidad; 4 es un buen valor. |
| Dar permisos al usuario | Da acceso completo al usuario de tus servicios, si es distinto del que usa la app. Debe existir en el destino. |

> [!IMPORTANT]
> Un respaldo hecho sin los datos de las tablas de log no los contiene, y no se pueden recuperar de él. Si escribes mal el nombre de una tabla, la app no avisa y copia sus datos.

## Cómo protege tus datos

![Confirmación escrita antes de reemplazar una base](docs/img/confirmar.png)

- **Confirmación escrita.** Reemplazar una base local pide `CONFIRMAR`; cualquier otra pide su host completo.
- **Producción cerrada.** Para restaurar en ella, cambiarle el tipo o el servidor, o eliminarla, hay que escribir su host. Tampoco se acepta otro entorno que apunte al mismo servidor.
- **Revisión previa.** La versión, las extensiones y los permisos se comprueban antes de tocar el destino.
- **Respaldos completos.** Un archivo recibe su nombre final solo después de leerse entero.

> [!WARNING]
> Si llegas a producción por un túnel, por ejemplo `localhost:6000`, la app no puede saber que es producción. Registra ese entorno con el tipo **Producción**.

### Usa una cuenta de solo lectura en producción

Así el propio servidor rechaza cualquier escritura, aunque alguien se equivoque. Necesita Postgres 14 o posterior:

```sql
CREATE ROLE solo_lectura LOGIN PASSWORD 'pon-una-clave-larga'
  NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT pg_read_all_data TO solo_lectura;
ALTER ROLE solo_lectura SET default_transaction_read_only = on;
```

Esta cuenta puede leer todos los datos del servidor, así que cuida su clave igual que las demás.

## Agentes

Un agente como Claude Code puede usar tus entornos a través de Compuerta, por MCP. No recibe las claves y solo hace lo que permitas en cada proyecto. Todo viene apagado.

![Permisos de los agentes en cada entorno](docs/img/agentes.png)

1. En la pestaña **Agentes**, activa **Permitir agentes** y elige los permisos de cada entorno.
2. Copia el comando que aparece abajo y ejecútalo una vez en tu terminal.
3. Pídele algo, por ejemplo: «Prueba la migración `014_descuentos.sql` en Dev con Compuerta».

| Permiso | Qué puede hacer | Producción |
| --- | --- | --- |
| Consultar | Leer tablas y datos: una consulta a la vez, hasta 200 filas | Sí, con una cuenta de solo lectura |
| Probar scripts | Ejecutar archivos `.sql` en una copia temporal, que se elimina al terminar | Nunca |
| Aplicar scripts | Ejecutar archivos `.sql` en la base, después de que los apruebes | Nunca |

Antes de aplicar, la app te muestra el texto exacto que se va a ejecutar. Si prefieres no aprobar cada vez, marca **Sin preguntarme** en ese entorno.

![Aprobación de los scripts que pide un agente](docs/img/aprobar.png)

Ten en cuenta:

- Con **Consultar**, el agente lee los datos que devuelve la base, también los personales.
- La copia de **Probar scripts** tiene solo la estructura. Si pides probar con datos, también detecta errores que dependen de las filas, pero tarda más.
- **Probar scripts** crea una base y un usuario temporales en el mismo servidor, así que la cuenta del entorno necesita permiso para crearlos.
- Un entorno que pide la clave cada vez no está disponible para los agentes.
- No usa ningún puerto: el agente inicia Compuerta cuando la necesita.

## Memorias de Engram

Si usas [Engram](https://github.com/Gentleman-Programming/engram), desde **Memorias** puedes llevar a otro equipo solo los proyectos que elijas. **Exportar** crea un archivo por proyecto. En el otro equipo, arrastra esos archivos a **Importar**: las memorias que ya existen no se repiten.

![Exportar memorias de Engram por proyecto](docs/img/engram.png)

> [!CAUTION]
> Los archivos exportados contienen el texto de tus memorias. No los subas a un repositorio.

## Historial

Abre un traspaso para ver su registro, restaurar ese mismo archivo o preparar la operación de nuevo. Los pedidos de los agentes también quedan aquí, sin los datos que devolvieron.

![Historial de traspasos con el registro de uno abierto](docs/img/historial.png)

## Si algo falla

| Mensaje | Qué revisar |
| --- | --- |
| No se llega a un entorno | La VPN, el host y el puerto. |
| Exige SSL | Pon SSL en **Obligatorio** en ese entorno. |
| Faltan extensiones | Instálalas en el destino. Para `vector` en local sirve la imagen `pgvector/pgvector`. |
| `permission denied` en tus servicios | Escribe su usuario en **Dar permisos al usuario** y restaura otra vez. |

## Desarrollo

Está hecha con Tauri 2: motor en Rust e interfaz en HTML, CSS y JavaScript sin empaquetador. Necesitas Rust y Node.

```bash
npm install
npm run dev
```

| Comando | Qué hace |
| --- | --- |
| `npm test` | Pruebas rápidas. |
| `npm run test:pg` | Prueba el motor contra servidores reales en contenedores temporales. Necesita Docker. |
| `npm run test:mcp` | Prueba el servidor MCP y sus límites contra bases temporales. Necesita Docker. |
| `npm run build` | Crea el instalador del sistema actual. |
| `npm run smoke` | Maneja la app compilada en Windows contra servidores simulados. Necesita Docker y haber compilado. |
| `npm run shots` | Rehace las capturas de este documento. Necesita Chrome. |

Con la variable `COMPUERTA_DATA` apuntando a una carpeta, la app usa esa configuración y no la tuya.

| Ruta | Contenido |
| --- | --- |
| `src-tauri/src/guard.rs` | Reglas que deciden si una base se puede reemplazar |
| `src-tauri/src/job.rs` | Pasos del respaldo y la restauración |
| `src-tauri/src/pg.rs` | Ejecución de las herramientas de Postgres |
| `src-tauri/src/secrets.rs`, `envfile.rs` | Claves y archivos `.env` |
| `src-tauri/src/agents.rs`, `mcp.rs` | Permisos de los agentes y servidor MCP |
| `src-tauri/src/engram.rs` | Exportar e importar memorias |
| `src-tauri/src/app.rs` | Operaciones, independientes de Tauri |
| `ui/` | Interfaz |
| `docs/shots.mjs` | Capturas, con un motor simulado |

## Licencia

[MIT](LICENSE).
