# pplay

CLI to publish Android apps to Google Play using the Google Play Developer API.
Node ≥ 22, no dependencies.

## Installation

```sh
ln -sf "$PWD/bin/pplay.mjs" ~/.local/bin/pplay
```

## Usage

```sh
pplay apps                                   # apps in apps.json and whether the account has access
pplay status myapp                           # which version is on each track
pplay publish myapp --build                  # build and publish to alpha (closed testing)
pplay publish myapp --dry-run                # check everything without uploading anything
pplay promote myapp --to production          # from alpha to production (asks for confirmation)
pplay promote myapp --to production --rollout 20%
pplay listing myapp --dry-run                # what would change in the store listing
pplay listing myapp                          # upload listing texts and images
pplay details myapp                          # contact email and website (details in apps.json)
pplay help
```

`publish`:
1. Checks the AAB. If `build.gradle.kts` is newer than the AAB, it asks you to rebuild.
   If it is signed with the debug key, it stops (it reads the signature with `keytool`, from the JDK).
2. Checks that release notes exist for every language, at most 500 characters each.
3. Opens an edit on Play.
4. Uploads the bundle with the resumable upload, in 2 MB chunks with progress. If a chunk fails, it resumes where it left off. If that versionCode was already uploaded with the same content, it doesn't upload it again.
5. Assigns the release to the track with its notes.
6. Validates and commits the edit.

If anything fails or you press Ctrl+C, it deletes the edit.

`listing` uploads the store listing from the `listings` folder (the Gradle Play Publisher layout):

```
listings/<language>/title.txt               max. 30 characters
listings/<language>/short-description.txt   max. 80
listings/<language>/full-description.txt    max. 4000
listings/<language>/video-url.txt           optional
listings/<language>/graphics/icon/*.png                   512 × 512
listings/<language>/graphics/feature-graphic/*.png        1024 × 500
listings/<language>/graphics/phone-screenshots/*.png      in alphabetical order
listings/<language>/graphics/seven-inch-screenshots/*.png
listings/<language>/graphics/ten-inch-screenshots/*.png
```

It compares with what is on Play and only changes what differs. A language's texts are replaced
as a whole (a missing file leaves the field empty). All images of a type are replaced if they don't
match (sha256 and order). If a type has no folder, it isn't touched, and neither are languages that
only exist on Play.

If Play responds that the changes can't be sent for review automatically (this happens when there
are pending changes made by hand in Play Console), run again with `--no-review` and send them from
Play Console → Publishing overview. This works for `publish`, `promote` and `listing`.

Every request has a timeout and is retried on network failures, 429 and 5xx.

## Configuration

Copy `apps.example.json` to `apps.json` (it is gitignored) and define each app there:

| Field | What it is |
|---|---|
| `package` | Package name. |
| `project` | Project folder. |
| `buildTask` | Gradle task for `--build`. |
| `aab` | Path to the AAB. |
| `gradleFile` | `versionCode` and `versionName` are read from here. |
| `releaseNotes` | Folder with `<language>/default.txt`. |
| `listings` | Store listing folder (optional, for `listing`). |
| `languages` | Required languages for the notes and the listing. |
| `details` | Store contact info for `details`: `contactEmail`, `contactWebsite`, `contactPhone`, `defaultLanguage` (optional). |

`details` changes what the API allows in "Store settings": contact info and the default language.
Category, privacy policy and the "App content" declarations aren't in the API: fill them in
Play Console.

The `aab`, `gradleFile`, `releaseNotes` and `listings` paths are relative to the project.

To add an app:
1. Add it to `apps.json`.
2. Grant the service account access to that app in Play Console → Users and permissions.
3. Run `pplay apps` to check it.

If `pplay apps` says "Package not found", the app may not exist yet. The API can't create apps
or grant itself permissions. Do it in Play Console:
1. **Create app**: name, package, default language, app or game, free or paid, and accept the declarations.
2. Grant the service account access to that app (Users and permissions → the account → Add app).

The first AAB can now be uploaded with `pplay publish` (it used to require a manual upload).

From there, `pplay listing` and `pplay publish` take care of the rest. Until the app has been
published for the first time, Play only accepts draft releases: use `pplay publish <app> --status draft`
and roll out the first one from Play Console once the dashboard has no pending tasks.

## The key

The service account JSON key lives in this folder (`serviceAccount` in `apps.json`, or the
`PPLAY_KEY` environment variable). It is a secret: `.gitignore` excludes it, and it must never be uploaded anywhere.

## Limitations

- The API doesn't report whether the 12-testers-for-14-days requirement for production is met.
- With managed publishing off, whatever is committed is sent for review and goes live once Google approves it.
