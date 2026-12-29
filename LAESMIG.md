# Sejlads web

Rute, vejr og skibe i browseren. Gemmer intet om brugerne på serveren. Ruter ligger kun i den enkelte browser.

## Læg den på Render

1. GitHub: nyt repository, vælg Private. Klik "uploading an existing file", og træk alt indholdet af denne mappe ind (ikke selve mappen). Klik Commit changes.
2. Render: log ind med GitHub. New > Blueprint > Connect ved dit repository.
3. Udfyld PASSWORD (koden til siden) og CONTACT (din e-mail). Klik Deploy Blueprint.
4. Åbn adressen, der ender på .onrender.com. Skriv koden. Åbn derefter /tjek for at se, om alle kilder svarer.

Skift kode: Render > sejlads > Environment > PASSWORD. Alle skal så logge ind igen.
Hele tiden vågen: skift plan i render.yaml eller under Settings.

## Kør på egen computer

`PASSWORD=test CONTACT=dig@example.dk node server.mjs` og åbn http://localhost:8080. Kræver Node 22.

Kortet må ikke bruges til navigation. Kortbillederne kommer fra OpenStreetMaps server, som kun er til let brug.
