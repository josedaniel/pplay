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
pplay ayuda
```

`publish`:
1. Comprueba el AAB. Si el `build.gradle.kts` es más reciente que el AAB, pide recompilar.
2. Comprueba que estén las notas de todos los idiomas, con 500 caracteres como máximo.
3. Abre una edición en Play.
4. Sube el bundle con la subida reanudable, en trozos de 2 MB con progreso. Si un trozo falla, sigue desde donde se quedó. Si ese versionCode ya estaba subido con el mismo contenido, no lo vuelve a subir.
5. Asigna la versión a la pista con sus notas.
6. Valida y confirma la edición.

Si algo falla o se pulsa Ctrl+C, borra la edición.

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
| `languages` | Idiomas obligatorios. |

Las rutas de `aab`, `gradleFile` y `releaseNotes` son relativas al proyecto.

Para añadir una app:
1. Añádela en `apps.json`.
2. Da permisos a la cuenta de servicio en esa app desde Play Console → Usuarios y permisos.
3. Ejecuta `pplay apps` para comprobarlo.

## La clave

La clave JSON de la cuenta de servicio está en esta carpeta (`serviceAccount` en `apps.json`, o la
variable `PPLAY_KEY`). Es un secreto: `.gitignore` la excluye, y no debe subirse a ningún sitio.

## Límites

- La API no dice si se cumple lo de los 12 testers durante 14 días para pasar a producción.
- Con la publicación gestionada desactivada, lo que se confirma se envía a revisión y sale cuando Google lo aprueba.
