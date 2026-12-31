**English** | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | [Deutsch](README.de.md) | [繁體中文](README.zh-TW.md) | [한국어](README.ko.md) | [Français](README.fr.md) | [Español (Latinoamérica)](README.es.md) | [Português (Brasil)](README.pt-BR.md) | [Русский](README.ru.md) | [Українська](README.uk.md)

# Folder Zones

Sort whole folders, single notes and other files such as PDFs and images into five zones, by dragging them, without moving your files.

Drag folders into zones. Your files stay where they are.

![Drag folders into zones. Your files stay where they are.](assets/sort.gif)

Open a folder, put things in your own order, and refer to a resource from a project.

![Open a folder, put things in your own order, and refer to a resource from a project.](assets/open.gif)

Archive what is finished. Archived notes are read-only, and you can take them out again at any time.

![Archive what is finished. Archived notes are read-only, and you can take them out again at any time.](assets/archive.gif)

> Status: 0.1.1, not yet tried on phones or with real sync services. Back up your vault first. See [CHANGELOG.md](CHANGELOG.md).

## The zones

| Zone | What goes there |
|---|---|
| **Projects** | Work with a goal and a due date. Both are required. |
| **Areas** | Things you look after with no end date. |
| **Resources** | Useful references and topics of interest, including ones you use often. |
| **Archives** | Finished or inactive work. |
| **Unsorted** | Everything you have not sorted yet. |

The colours follow that priority: Projects stand out the most, Archives the least. Unsorted is coloured only while something is waiting there. You can choose the colour of each zone in the settings.

## What it does

- **Home, icons and a tree.** Home shows the five zones, with subfolders as branches under their folder. Open a zone or folder and its contents appear in the right sidebar as icons or a list, above the details of what you select (hold Cmd/Ctrl to open them in the main area instead), or browse everything in a sidebar tree. Home can also be Obsidian’s start screen, and the tree can take the place of the file list on startup.
- **Drag and drop.** Drag items between zones, folders and views, or use the menu, the keyboard or commands. You can also drag a whole tag or month group, or files and folders from Obsidian’s own file list. Drag items on the home screen, in the right sidebar or in the tree into your own order, or drag the heading of a zone onto another to swap the two.
- **Select, copy and paste.** Drag a box from empty space to select several items. Copy, cut and paste work from the right-click menu and with Cmd/Ctrl+C, X and V.
- **Tags.** Right-click a note to add a tag, or a folder to tag every note in it.
- **Reminders.** Folder Zones tells you when a Project’s deadline is near, on the day and just after it passes. You can also set your own reminder with a date, a time and a note from the right-click menu. A subfolder in any zone except Archives can have its own deadline and reminders, separate from its main folder.
- **Files stay where they are.** Moving something between zones changes its record, not its place. Files move only when you drop them into a folder or take them out of one, and Obsidian then updates the links according to your settings.
- **References.** Copy a Resource into a Project (hold Option on Mac or Ctrl elsewhere while dragging) to refer to it without duplicating it. If you edit a Resource that several places use, you choose between a separate copy and changing the shared one. Changes in a copy can be proposed back to the original.
- **Archives that do not change.** Archiving saves the notes, their attachments and the version of every note they refer to. Archived notes cannot be edited in Obsidian; if another program changes one, you are told and can restore it. You can take something out of Archives at any time, and the archived version is kept.
- **Review.** Lists projects that have gone quiet, projects without a goal and things no longer used. Nothing changes by itself.
- **Search** in names and text, including Japanese, with filters such as `in:archive`.
- **Trash can.** Things you throw away stay in place until you delete them permanently.
- **Undo** for almost every operation. Permanent deletion cannot be undone.
- **Several devices.** Each device writes only its own log, so your sync service has no shared file to conflict over.
- **Leave any time.** Export everything into ordinary folders by zone, or remove all of the plugin’s keys from your notes.

The interface follows Obsidian’s language: English, Japanese, Chinese (Simplified and Traditional), German, Korean, French, Spanish (Latin America), Portuguese (Brazil), Russian and Ukrainian. Other languages see English, and the names of the zones are the same everywhere. Translations other than English and Japanese have not yet been checked by native speakers; corrections are welcome.

## Where data is kept

- **In your notes:** properties whose names start with `folderzones_`. Only two others are ever changed: `aliases` when the title differs from the file name, and `tags` when you add or remove tags.
- **Other files (PDFs, images, canvases and so on):** nothing is written into them. Their zone and place are kept in the operation log.
- **In your vault:** a `_folder-zones` folder with the operation log and the saved versions. **Do not delete it**: archived versions live there. With Obsidian Sync, turn on syncing of *all other types* of files. You can add `_folder-zones/` to *Excluded files* to keep it out of search.
- **On this device, outside the vault:** the device identifier in local storage, and the search index and usage history in IndexedDB.
- **Clipboard:** written only when you copy items or links.
- **Network:** none. The plugin sends nothing anywhere, and there is no telemetry.

Installing the plugin writes nothing to your vault until you sort something or run the setup.

## Limits

- Reminders appear only while Obsidian is running; missed ones appear the next time you open it. On phones they appear only inside Obsidian.
- Archived notes are protected inside Obsidian only. Other apps can still change the files; the plugin detects this and offers to restore them.
- Permanent deletion cannot reach backups, your sync service’s history or devices that have not synced.
- A note whose properties (YAML) cannot be read cannot be sorted or archived until you fix them, so that nothing in them is lost.
- Files other than notes cannot have tags, and files larger than 200 MB cannot be archived on their own. If you rename such a file outside Obsidian and another file has the same size and time, the plugin cannot tell them apart and asks you to check.

## Install

Download the files from the [latest release](https://github.com/matthew-pot/obsidian-folder-zones/releases/latest). Copy `main.js`, `manifest.json` and `styles.css` into `.obsidian/plugins/folder-zones/`, then turn on the plugin. The tree appears as a tab in the left sidebar, next to the file list. If you close it, the **Open tree** command brings it back.

## Development

```
npm ci
npm test
npm run build
npm run perf
```

## License

[MIT](LICENSE). Bundled libraries: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

PARA is a trademark of Forte Labs, LLC, registered in the United States. This plugin is an independent project, not affiliated with or endorsed by Forte Labs.
