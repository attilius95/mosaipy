// Weather station: the tablet's location (or Udine when the location is missing), data from
// Open-Meteo without a key, refreshed every 15 minutes. Current weather and the next 6 hours.
import { useEffect, useState } from "react";
import { View, Text, StyleSheet } from "react-native";
import { useNow, useLocation, useScreen } from "mosaipy";

type Forecast = {
  current: { temperature_2m: number; apparent_temperature: number; relative_humidity_2m: number; wind_speed_10m: number; weather_code: number };
  hourly: { time: string[]; temperature_2m: number[]; weather_code: number[]; precipitation_probability: number[] };
  daily: { temperature_2m_max: number[]; temperature_2m_min: number[] };
};

const FALLBACK = { latitude: 46.0626, longitude: 13.2345 };

// English first and as the fallback, then it/es/fr/de: the language is the tablet's.
const TEXTS = {
  en: { sky: ["Clear", "Partly cloudy", "Overcast", "Fog", "Drizzle", "Rain", "Snow", "Showers", "Snow showers", "Thunderstorm"], feelsLike: "feels like", humidity: "humidity", wind: "wind", loading: "Loading the weather…", unavailable: "Weather unavailable" },
  it: { sky: ["Sereno", "Poco nuvoloso", "Coperto", "Nebbia", "Pioviggine", "Pioggia", "Neve", "Rovesci", "Rovesci di neve", "Temporale"], feelsLike: "percepita", humidity: "umidità", wind: "vento", loading: "Carico il meteo…", unavailable: "Meteo non raggiungibile" },
  es: { sky: ["Despejado", "Poco nuboso", "Cubierto", "Niebla", "Llovizna", "Lluvia", "Nieve", "Chubascos", "Chubascos de nieve", "Tormenta"], feelsLike: "sensación", humidity: "humedad", wind: "viento", loading: "Cargando el tiempo…", unavailable: "Tiempo no disponible" },
  fr: { sky: ["Dégagé", "Peu nuageux", "Couvert", "Brouillard", "Bruine", "Pluie", "Neige", "Averses", "Averses de neige", "Orage"], feelsLike: "ressenti", humidity: "humidité", wind: "vent", loading: "Chargement de la météo…", unavailable: "Météo indisponible" },
  de: { sky: ["Klar", "Leicht bewölkt", "Bedeckt", "Nebel", "Nieselregen", "Regen", "Schnee", "Schauer", "Schneeschauer", "Gewitter"], feelsLike: "gefühlt", humidity: "Luftfeuchte", wind: "Wind", loading: "Wetter wird geladen…", unavailable: "Wetter nicht verfügbar" },
};
const language = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2); } catch { return "en"; }
})() as keyof typeof TEXTS;
const T = TEXTS[language] || TEXTS.en;

function sky(code: number): [string, string] {
  const c = T.sky;
  if (code === 0) return ["☀️", c[0]];
  if (code <= 2) return ["🌤️", c[1]];
  if (code === 3) return ["☁️", c[2]];
  if (code <= 48) return ["🌫️", c[3]];
  if (code <= 57) return ["🌦️", c[4]];
  if (code <= 67) return ["🌧️", c[5]];
  if (code <= 77) return ["🌨️", c[6]];
  if (code <= 82) return ["🌧️", c[7]];
  if (code <= 86) return ["🌨️", c[8]];
  return ["⛈️", c[9]];
}

export default function Weather() {
  const now = useNow(60_000);
  const location = useLocation() || FALLBACK;
  const { width } = useScreen();
  const [data, setData] = useState<Forecast | null>(null);
  const [error, setError] = useState<string | null>(null);
  const quarter = Math.floor(now.getTime() / 900_000);

  useEffect(() => {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${location.latitude.toFixed(2)}&longitude=${location.longitude.toFixed(2)}` +
      "&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code" +
      "&hourly=temperature_2m,weather_code,precipitation_probability&daily=temperature_2m_max,temperature_2m_min" +
      "&timezone=auto&forecast_days=2";
    fetch(url)
      .then((r) => r.json())
      .then((d) => {
        // An error answer (rate limit, bad request) has no forecast in it: keep showing the
        // last good one and try again at the next quarter of an hour.
        if (!d?.current || !d?.hourly?.time) throw new Error(d?.reason || "no forecast in the answer");
        setData(d);
        setError(null);
      })
      .catch((e) => setError(String(e?.message || e)));
  }, [quarter, location.latitude.toFixed(2), location.longitude.toFixed(2)]);

  if (!data) {
    return <View style={s.background}><Text style={s.small}>{error ? `${T.unavailable}: ${error}` : T.loading}</Text></View>;
  }

  const [icon, text] = sky(data.current.weather_code);
  // Open-Meteo's hours are local (timezone=auto): compare with the local time, not UTC.
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const nowIso = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}T${pad2(now.getHours())}`;
  const from = Math.max(0, data.hourly.time.findIndex((t) => t.slice(0, 13) >= nowIso));
  const next = data.hourly.time.slice(from + 1, from + 7).map((t, i) => ({
    hour: t.slice(11, 16),
    temp: data.hourly.temperature_2m[from + 1 + i],
    icon: sky(data.hourly.weather_code[from + 1 + i])[0],
    rain: data.hourly.precipitation_probability[from + 1 + i],
  }));
  const u = width / 100;

  return (
    <View style={s.background}>
      <View style={s.row}>
        <Text style={{ fontSize: u * 16 }}>{icon}</Text>
        <View style={{ marginLeft: u * 3 }}>
          <Text style={[s.big, { fontSize: u * 14 }]}>{Math.round(data.current.temperature_2m)}°</Text>
          <Text style={[s.text, { fontSize: u * 3 }]}>{text}</Text>
        </View>
      </View>
      <Text style={[s.small, { fontSize: u * 2.4, marginTop: u * 2 }]}>
        {T.feelsLike} {Math.round(data.current.apparent_temperature)}° · {T.humidity} {data.current.relative_humidity_2m}% · {T.wind} {Math.round(data.current.wind_speed_10m)} km/h
        {"  ·  "}min {Math.round(data.daily.temperature_2m_min[0])}° max {Math.round(data.daily.temperature_2m_max[0])}°
      </Text>
      <View style={[s.row, { marginTop: u * 5 }]}>
        {next.map((p) => (
          <View key={p.hour} style={[s.hour, { width: u * 13, paddingVertical: u * 1.5 }]}>
            <Text style={[s.small, { fontSize: u * 2.2 }]}>{p.hour}</Text>
            <Text style={{ fontSize: u * 5, marginVertical: u * 0.8 }}>{p.icon}</Text>
            <Text style={[s.text, { fontSize: u * 3 }]}>{Math.round(p.temp)}°</Text>
            <Text style={[s.small, { fontSize: u * 1.8 }]}>{p.rain}% 💧</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  background: { flex: 1, backgroundColor: "#0b1530", alignItems: "center", justifyContent: "center", padding: 24 },
  row: { flexDirection: "row", alignItems: "center" },
  big: { color: "#fff", fontWeight: "200" },
  text: { color: "#e3e9f8" },
  small: { color: "#8fa0c8", textAlign: "center" },
  hour: { alignItems: "center", backgroundColor: "#ffffff10", borderRadius: 14, marginHorizontal: 6 },
});
