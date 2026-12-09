# pplay

CLI para publicar las apps de Pascal Apps en Google Play con la Google Play Developer API.
Node ≥ 22, sin dependencias.

## Instalación

```sh
ln -sf "$PWD/bin/pplay.mjs" ~/.local/bin/pplay
```

## Uso

```sh
pplay apps                                   # apps de apps.json y si la cuenta tiene acceso
pplay status clima                           # qué versión hay en cada pista
pplay publish clima --build                  # compila y publica en alpha (prueba cerrada)
pplay publish clima --dry-run                # comprueba todo sin subir nada
pplay promote clima --to production          # de alpha a producción (pide confirmación)
pplay promote clima --to production --rollout 20%
pplay listing pascal --dry-run               # qué cambiaría en la ficha de la tienda
pplay listing pascal                         # sube textos e imágenes de la ficha
pplay details pascal                         # correo y web de contacto (details de apps.json)
pplay ayuda
```

`publish`:
1. Comprueba el AAB. Si el `build.gradle.kts` es más reciente que el AAB, pide recompilar.
   Si está firmado con la clave de debug, no sigue (mira la firma con `keytool`, del JDK).
2. Comprueba que estén las notas de todos los idiomas, con 500 caracteres como máximo.
3. Abre una edición en Play.
4. Sube el bundle con la subida reanudable, en trozos de 2 MB con progreso. Si un trozo falla, sigue desde donde se quedó. Si ese versionCode ya estaba subido con el mismo contenido, no lo vuelve a subir.
5. Asigna la versión a la pista con sus notas.
6. Valida y confirma la edición.

Si algo falla o se pulsa Ctrl+C, borra la edición.

`listing` sube la ficha de la tienda desde la carpeta `listings` (la estructura de Gradle Play Publisher):

```
listings/<idioma>/title.txt               máx. 30 caracteres
listings/<idioma>/short-description.txt   máx. 80
listings/<idioma>/full-description.txt    máx. 4000
listings/<idioma>/video-url.txt           opcional
listings/<idioma>/graphics/icon/*.png                   512 × 512
listings/<idioma>/graphics/feature-graphic/*.png        1024 × 500
listings/<idioma>/graphics/phone-screenshots/*.png      en orden alfabético
listings/<idioma>/graphics/seven-inch-screenshots/*.png
listings/<idioma>/graphics/ten-inch-screenshots/*.png
```

Compara con lo que hay en Play y solo cambia lo distinto. Los textos de un idioma se sustituyen
enteros (un archivo que falta deja el campo vacío). Las imágenes de un tipo se sustituyen todas si no
coinciden (sha256 y orden). Si un tipo no tiene carpeta, no se toca, y tampoco los idiomas que solo
están en Play.

Si Play responde que los cambios no se pueden enviar a revisión automáticamente (pasa cuando hay
cambios pendientes hechos a mano en Play Console), repite con `--no-review` y envíalos desde
Play Console → Resumen de la publicación. Vale para `publish`, `promote` y `listing`.

Todas las peticiones tienen un tiempo de espera y se reintentan ante fallos de red, 429 y 5xx.

## Configuración

`apps.json` define cada app:

| Campo | Qué es |
|---|---|
| `package` | Nombre del paquete. |
| `project` | Carpeta del proyecto. |
| `buildTask` | Tarea de Gradle para `--build`. |
| `aab` | Ruta del AAB. |
| `gradleFile` | De aquí se leen `versionCode` y `versionName`. |
| `releaseNotes` | Carpeta con `<idioma>/default.txt`. |
| `listings` | Carpeta de la ficha de la tienda (opcional, para `listing`). |
| `languages` | Idiomas obligatorios en las notas y en la ficha. |
| `details` | Contacto de la tienda para `details`: `contactEmail`, `contactWebsite`, `contactPhone`, `defaultLanguage` (opcional). |

`details` cambia lo que la API permite de «Configuración de la tienda»: el contacto y el idioma
predeterminado. La categoría, la política de privacidad y las declaraciones de «Contenido de la app»
no están en la API: se rellenan en Play Console.

Las rutas de `aab`, `gradleFile`, `releaseNotes` y `listings` son relativas al proyecto.

Para añadir una app:
1. Añádela en `apps.json`.
2. Da permisos a la cuenta de servicio en esa app desde Play Console → Usuarios y permisos.
3. Ejecuta `pplay apps` para comprobarlo.

Si `pplay apps` dice «Package not found», puede que la app aún no exista. La API no puede crear apps
ni darse permisos. Hay que hacerlo en Play Console:
1. **Crear app**: nombre, paquete, idioma predeterminado, app o juego, gratis o de pago, y aceptar las declaraciones.
2. Dar permisos a la cuenta de servicio en esa app (Usuarios y permisos → la cuenta → Agregar app).

El primer AAB ya se puede subir con `pplay publish` (antes había que subirlo a mano).

A partir de ahí, `pplay listing` y `pplay publish` se encargan del resto. Mientras la app no se haya
publicado nunca, Play solo acepta versiones en borrador: usa `pplay publish <app> --status draft` y
lanza la primera desde Play Console cuando el panel no tenga tareas pendientes.

## La clave

La clave JSON de la cuenta de servicio está en esta carpeta (`serviceAccount` en `apps.json`, o la
variable `PPLAY_KEY`). Es un secreto: `.gitignore` la excluye, y no debe subirse a ningún sitio.

## Límites

- La API no dice si se cumple lo de los 12 testers durante 14 días para pasar a producción.
- Con la publicación gestionada desactivada, lo que se confirma se envía a revisión y sale cuando Google lo aprueba.
