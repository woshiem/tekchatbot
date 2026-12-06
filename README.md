# Chatbot

Claude, GPT ve Gemini modellerini tek arayüzde, tek bakiyeyle kullanmak için Türkçe yapay zeka sohbet uygulaması.

Demo (salt okunur): https://tekchatbot.vercel.app

Node.js, Express, MongoDB, HTML/CSS/JS, IndexedDB, Vercel.

```bash
npm install
cp .env.example .env
npm start
```

Depodaki sürüm pasif modda: kayıt, giriş ve mesaj gönderme kapalı. Tam çalıştırmak için `server.js` ve `frontend/js/chat.js` içindeki `PASSIVE` değerini `false` yapın.
