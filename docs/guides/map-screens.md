# Map screens when init writes no route manifest

`usabl init` drafts `usabl.routes.json` from your router file. It writes that file only when it
reads at least one route there. An app whose routes are built at run time, or whose router file
init cannot find, gets `usabl.config.json` and no `usabl.routes.json`. An empty manifest would
list no screens, so init does not write one, and running init again will not create it.

Until you map the screens, `usabl check` reports each changed UI file as not covered. It does not
pass. `usabl doctor` and `usabl drift routes` point here when they find no manifest and init
would not write one.

## Map screens by hand

Pick one of the two ways below. Both files are guarded policy files, so commit them, and on a
pull request a code owner approves them.

### Add surfaces to usabl.config.json

A surface names one screen: its id, the URL usabl opens, and the source files that render it.
When a changed file is in `files`, usabl checks that screen.

```json
{
  "surfaces": [
    {
      "id": "settings",
      "url": "http://localhost:5173/settings",
      "files": ["src/pages/Settings.tsx", "src/components/SettingsForm.tsx"]
    }
  ]
}
```

usabl does not follow imports from a surface's files. List every file the screen renders that
you want a change to reach.

### Write usabl.routes.json yourself

The manifest lists each route with a screen id, its path, and the entry file that renders it.
usabl follows the imports of the entry file, so a change to any file it reaches maps to the
screen.

```json
{
  "routes": [
    { "screenId": "home", "url": "/", "entryFile": "src/pages/Home.tsx" },
    { "screenId": "settings", "url": "/settings", "entryFile": "src/pages/Settings.tsx" }
  ]
}
```

The `url` is a path. usabl adds it to `appBaseUrl` in `usabl.config.json`. Each screen id must
be unique in the manifest.

Once the manifest is there, `usabl drift routes` compares it with your router file and lists
routes that one has and the other does not.
