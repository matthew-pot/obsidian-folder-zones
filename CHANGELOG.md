# Changelog

## 0.2.1 (2027-01-01)

- The Japanese description of Areas no longer suggests that nothing in it can have a deadline. Other languages are unchanged.

## 0.2.0 (2027-01-01)

- Give a subfolder its own deadline and reminders, separate from its main folder. It works at any depth in Projects, Areas, Resources and Unsorted: right-click the subfolder, or use the details in the side panel. The date and the days left appear next to its name, and it can be later than the deadline of the main folder.
- Deadlines of subfolders follow renames and moves made in Obsidian, and pause while the folder is in Archives or the trash can. Once the folder’s contents are permanently deleted, its deadline and reminders are deleted too. If a folder is renamed outside Obsidian, Folder Zones tells you, and you can choose it again in the settings.
- A folder that holds subfolders with deadlines can be sorted by deadline.

## 0.1.1 (2026-12-29)

- The settings of Folder Zones appear in Obsidian’s settings search (Obsidian 1.13 or later).
- Paths that arrive through sync and point into a hidden folder are always refused, also when Obsidian’s configuration folder has another name.
- Simpler style rules, so that Obsidian has less to recalculate when the screen changes.

## 0.1.0 (2026-12-29)

- First version: five zones, home, windows, tree and side panel, references, archives that keep their versions, review, search, trash can, setup, export and removal.
- Drag folders and notes from one zone to another: on the home screen, in the right sidebar, in the tree, or from Obsidian’s own file list. Drag a tag or month group to move everything in it.
- Sort PDFs, images, canvases and other files too, just like notes. Nothing is written into them.
- Drag folders, notes and groups on the home screen, in the right sidebar and in the tree into any order you like. Each zone and folder remembers its own order, and you can switch back at any time from the sort menu in the right sidebar or by right-clicking empty space in a zone on the home screen. Your notes are not changed.
- Swap the position of two zones: drag the heading of a zone on the home screen, or its row in the tree, onto another zone.
- Copy, cut and paste folders, notes and groups from the right-click menu or with Cmd/Ctrl+C, X and V. The menu says what pasting will do.
- Right-click a note or folder to add a tag, also in Obsidian’s own file list. Tagging a folder tags every note in it, subfolders included, and can be undone in one step.
- Drag a box from any empty space to select several items, on the home screen, in the right sidebar and in the tree.
- Subfolders appear as branches under their folder on the home screen. Open and close them with the triangle or the left and right arrow keys; the state is remembered.
- Right-click a folder and choose **Create subfolder** to make an empty folder inside it.
- Right-click an empty spot in a zone and choose **New folder** to make a folder in that zone. This also works on empty space in the right sidebar and on a zone’s row in the tree.
- Each zone on the home screen lists everything in it. Scroll over a zone, or use the up and down arrow keys, to see what does not fit.
- Projects show their deadline next to the name, along with the days left. When the home screen is narrow, the date stays, the name is cut short, and the colour of the date shows when it is close or past. Point at an item to see its full name and deadline right away.
- Reminders for Projects: three days before, the day before, on the day and the day after the deadline, at 9:00 by default; change this in the settings. You can also set your own reminder with a date, a time and a note. They appear in Obsidian, and as system notifications on a computer when Obsidian is not in front.
- The buttons at the top all fit when the right sidebar is narrow.
- Choose the colour of each zone, and so of its folders, in the settings: nine colours that adapt to the theme and to light and dark mode, or any colour of your own.
- Make Folder Zones the start screen of Obsidian: on startup, or on startup and in new tabs.
- Have the Folder Zones tree in front of the file list in the left sidebar when Obsidian starts (off by default). The setup asks once, and the settings can turn it off again.
- The tree gets its own tab in the left sidebar when you first turn the plugin on. The file list stays in front, and if you close the tab it does not come back by itself.
- Dates follow the language of Obsidian: 12/22/2026 in English (US); 2026-12-22 in Japanese, Korean, Chinese, Mongolian, Swedish, Lithuanian, Hungarian and Persian; 22.12.2026 in German, Polish, Russian and other languages that write dots; 22. 12. 2026 in Czech and Slovak; 22-12-2026 in Dutch; and 22/12/2026 in British English and the rest. **Date format** in the settings chooses one of them whatever the language.
- Eleven languages, following Obsidian’s language: English, Japanese, Chinese (Simplified and Traditional), German, Korean, French, Spanish (Latin America), Portuguese (Brazil), Russian and Ukrainian, with a README in each. The setup also suggests zones from folder names in these languages, such as “Projekte” or “资源”.
