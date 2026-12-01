const express = require('express');
const app = express();
const http = require('http').Server(app);
const io = require('socket.io')(http, { cors: { origin: "*" } });
const path = require('path');

app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Очередь ожидания: timeControl -> { socketId, nick, rating }
const waitingPlayers = {};
// Активные комнаты: roomId -> state
const rooms = {};

function parseTimeControl(tc) {
    const parts = String(tc || '5+0').split('+');
    const mins = parseInt(parts[0], 10) || 5;
    const inc = parseInt(parts[1], 10) || 0;
    return { initialMs: mins * 60 * 1000, incMs: inc * 1000 };
}

function getCategory(tc) {
    const mins = parseInt(String(tc).split('+')[0], 10) || 5;
    if (mins <= 2) return 'bullet';
    if (mins <= 5) return 'blitz';
    return 'rapid';
}

io.on('connection', (socket) => {
    // Поиск игры
    socket.on('find_game', (payload) => {
        const timeControl = typeof payload === 'string' ? payload : payload.timeControl;
        const nick = (payload && payload.nick) ? String(payload.nick).slice(0, 18) : 'Player';
        const rating = (payload && typeof payload.rating === 'number') ? Math.round(payload.rating) : 1500;

        // Убираем игрока из других очередей, если он там был
        for (const tc in waitingPlayers) {
            if (waitingPlayers[tc]?.socketId === socket.id) {
                delete waitingPlayers[tc];
            }
        }

        const candidate = waitingPlayers[timeControl];
        const candidateSocket = candidate ? io.sockets.sockets.get(candidate.socketId) : null;

        if (candidate && candidateSocket && candidate.socketId !== socket.id) {
            delete waitingPlayers[timeControl];

            const roomId = 'room_' + Math.random().toString(36).substring(2, 9);
            const isFirstWhite = Math.random() < 0.5;

            const whitePlayer = isFirstWhite
                ? { id: socket.id, nick, rating }
                : { id: candidate.socketId, nick: candidate.nick, rating: candidate.rating };

            const blackPlayer = isFirstWhite
                ? { id: candidate.socketId, nick: candidate.nick, rating: candidate.rating }
                : { id: socket.id, nick, rating };

            const { initialMs, incMs } = parseTimeControl(timeControl);

            rooms[roomId] = {
                roomId,
                timeControl,
                category: getCategory(timeControl),
                white: whitePlayer,
                black: blackPlayer,
                wTime: initialMs,
                bTime: initialMs,
                incMs,
                turn: 'w',
                lastTick: Date.now(),
                finished: false
            };

            const wSock = io.sockets.sockets.get(whitePlayer.id);
            const bSock = io.sockets.sockets.get(blackPlayer.id);
            if (wSock) wSock.join(roomId);
            if (bSock) bSock.join(roomId);

            io.to(whitePlayer.id).emit('game_started', {
                roomId,
                color: 'w',
                timeControl,
                initialMs,
                incMs,
                me: whitePlayer,
                opponent: blackPlayer
            });

            io.to(blackPlayer.id).emit('game_started', {
                roomId,
                color: 'b',
                timeControl,
                initialMs,
                incMs,
                me: blackPlayer,
                opponent: whitePlayer
            });
        } else {
            waitingPlayers[timeControl] = { socketId: socket.id, nick, rating };
            socket.emit('waiting_for_opponent');
        }
    });

    // Отмена поиска
    socket.on('cancel_search', () => {
        for (const tc in waitingPlayers) {
            if (waitingPlayers[tc]?.socketId === socket.id) {
                delete waitingPlayers[tc];
            }
        }
    });

    // Ход игрока
    socket.on('move', (data) => {
        const room = rooms[data.roomId];
        if (!room || room.finished) return;

        const now = Date.now();
        const elapsed = now - room.lastTick;

        if (room.turn === 'w' && socket.id === room.white.id) {
            room.wTime = Math.max(0, room.wTime - elapsed);
            if (room.wTime === 0) {
                finishRoom(room, 'b', 'timeout');
                return;
            }
            room.wTime += room.incMs;
            room.turn = 'b';
            room.lastTick = now;
        } else if (room.turn === 'b' && socket.id === room.black.id) {
            room.bTime = Math.max(0, room.bTime - elapsed);
            if (room.bTime === 0) {
                finishRoom(room, 'w', 'timeout');
                return;
            }
            room.bTime += room.incMs;
            room.turn = 'w';
            room.lastTick = now;
        } else {
            return;
        }

        io.to(room.roomId).emit('move', {
            moveData: data.moveData,
            senderId: socket.id,
            wTime: room.wTime,
            bTime: room.bTime,
            turn: room.turn
        });
    });

    // Сдача партии
    socket.on('resign', (roomId) => {
        const room = rooms[roomId];
        if (!room || room.finished) return;
        const winner = socket.id === room.white.id ? 'b' : 'w';
        finishRoom(room, winner, 'resign');
    });

    // Завершение по мату / ничьей с клиента
    socket.on('game_ended', ({ roomId, winner, reason }) => {
        const room = rooms[roomId];
        if (!room || room.finished) return;
        finishRoom(room, winner, reason);
    });

    // Отключение игрока
    socket.on('disconnect', () => {
        for (const tc in waitingPlayers) {
            if (waitingPlayers[tc]?.socketId === socket.id) {
                delete waitingPlayers[tc];
            }
        }

        for (const roomId in rooms) {
            const room = rooms[roomId];
            if (!room.finished && (room.white.id === socket.id || room.black.id === socket.id)) {
                const winner = room.white.id === socket.id ? 'b' : 'w';
                finishRoom(room, winner, 'disconnect');
            }
        }
    });
});

function finishRoom(room, winner, reason) {
    if (room.finished) return;
    room.finished = true;
    io.to(room.roomId).emit('room_over', { winner, reason });
    setTimeout(() => {
        delete rooms[room.roomId];
    }, 15000);
}

// Проверка падения флага на сервере каждые 250 мс
setInterval(() => {
    const now = Date.now();
    for (const roomId in rooms) {
        const room = rooms[roomId];
        if (room.finished) continue;

        const elapsed = now - room.lastTick;
        if (room.turn === 'w' && room.wTime - elapsed <= 0) {
            room.wTime = 0;
            finishRoom(room, 'b', 'timeout');
        } else if (room.turn === 'b' && room.bTime - elapsed <= 0) {
            room.bTime = 0;
            finishRoom(room, 'w', 'timeout');
        }
    }
}, 250);

const PORT = process.env.PORT || 3000;
http.listen(PORT, () => {
    console.log('IRCHESS сервер запущен на порту ' + PORT);
});
