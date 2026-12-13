# Limiar player

A small offline audio player (PWA) for long narrated episodes, made for listening in bed:
resume where you stopped, a sleep timer that fades out, stop at the end of an episode.

The audio never leaves the phone. Files are added from the phone's own storage and kept
inside the app (IndexedDB), grouped by the MP3s' own tags (album = show, track = number,
title = episode).
