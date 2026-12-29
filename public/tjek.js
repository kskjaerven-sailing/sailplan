// Vejret hentes direkte fra telefonen, så det skal også prøves herfra og ikke fra serveren.
(async () => {
  const main = document.querySelector('main'), list = document.querySelector('ul'); let bad = Number(main.dataset.bad), all = list.children.length;
  const day = new Date(); day.setUTCHours(0, 0, 0, 0); const iso = d => d.toISOString().slice(0, 19) + 'Z', time = iso(day) + '/' + iso(new Date(+day + 864e5));
  const get = async (url, how) => {
    let r = null; try { r = await fetch(url); } catch { /* ikke tilladt direkte */ }
    if (r?.ok) return [await r.json(), 'direkte'];
    const s = await fetch('/api/hent?u=' + encodeURIComponent(url)); if (!s.ok) throw new Error(`${r ? `direkte: ${r.status}, ` : ''}gennem serveren: ${s.status}`); return [await s.json(), 'gennem serveren'];
  };
  const om = 'timeformat=unixtime&forecast_days=6&latitude=55.90&longitude=12.65', num = v => (v ?? []).filter(x => typeof x === 'number').length;
  const tests = [
    ['Vind fra DMI (Open-Meteo)', `https://api.open-meteo.com/v1/forecast?wind_speed_unit=ms&cell_selection=sea&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&models=dmi_seamless&${om}`, b => [num(b.hourly?.wind_speed_10m), 'timer frem']],
    ['Bølger og strøm (Open-Meteo)', `https://marine-api.open-meteo.com/v1/marine?hourly=wave_height,wave_direction,ocean_current_velocity,ocean_current_direction&${om}`, b => [num(b.hourly?.wave_height), 'timer frem']],
    ['Fin strøm (DMI)', `https://opendataapi.dmi.dk/v1/forecastedr/collections/dkss_idw/cube?bbox=12.5,55.75,12.75,56&crs=crs84&parameter-name=current-u,current-v&datetime=${time}`, b => [num(b.ranges?.['current-u']?.values), 'tal']],
  ];
  for (const [name, url, read] of tests) {
    const li = document.createElement('li'), b = document.createElement('b'), small = document.createElement('small'); let ok = false;
    try { const [body, how] = await get(url), [n, word] = read(body); if (!n) throw new Error('tomt svar'); ok = true; small.textContent = `${n} ${word}, hentet ${how}`; } catch (e) { small.textContent = e.message; bad++; }
    b.textContent = ok ? 'Virker' : 'Fejl'; if (!ok) li.className = 'x'; li.append(b, ' ' + name, small); list.append(li); all++;
  }
  document.querySelector('h1').textContent = bad ? `${bad} af ${all} kilder svarer ikke rigtigt` : 'Alle kilder svarer';
})();
