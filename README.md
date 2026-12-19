# Say It Together

A small English speaking game for young children. Look at the picture, listen,
and say the sentence out loud together with a parent.

- Two themes: **for girls** (collect Friends and Treasures) and **for boys**
  (collect My Vehicles and Tasty Japan). The sentences, pictures and voices
  are the same in both themes, and learning progress and stars are shared.
- 36 blocks of 8 sentences (288 sentences). Every sentence earns 2 stars,
  even with a hint. Stars buy collection items in the shop.
- Finishing a block adds a new friend and a new vehicle to the shelves.
- Sentences a parent marks NG come back for review next time.

## Progress and privacy

There is no account and no server. All progress — blocks finished, stars,
review sentences, owned items and parent settings — is stored only in the
browser on each device (localStorage). Nothing is sent anywhere. Clearing
the browser's site data erases the progress; the parent screen can set a
starting block on a fresh device to restore the collection shelves.

## Running it

It is a plain static site (HTML/CSS/JavaScript, no build step). Serve the
folder with any static file server, for example:

```sh
python3 -m http.server 8000
```

then open <http://localhost:8000/>. It also works on GitHub Pages.
