const express = require('express');
const app = express();
const http = require('http').Server(app);
const io = require('socket.io')(http, { cors: { origin: "*" } });
const path = require('path');

app.use(express.static(__dirname));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const waitingPlayers = {};
const rooms = {};

function parseTimeControl(tc) {
    const [mStr, iStr] = String(tc || '5+0').split('+');
    return {
        initialMs: (parseInt(mStr, 10) || 5) * 60 * 1000,
        incMs: (parseInt(iStr, 10) || 0) * 1000
    };
}

io.on('connection', (socket) => {
    io.emit('online_count', io.engine.clientsCount);

    socket.on('find_game', (payload) => {
        const tc = typeof payload === 'string' ? payload : payload.timeControl;
        const nick = payload && payload.nick ? String(payload.nick).slice(0, 18) : 'Player';
        const rating = payload && typeof payload.rating === 'number' ? Math.round(payload.rating) : 1500;

        for (const k in waitingPlayers) {
            if (waitingPlayers[k] && waitingPlayers[k].socketId === socket.id) delete waitingPlayers[k];
        }

        const cand = waitingPlayers[tc];
        const candSock = cand ? io.sockets.sockets.get(cand.socketId) : null;

        if (cand && candSock && cand.socketId !== socket.id) {
            delete waitingPlayers[tc];
            const roomId = 'room_' + Math.random().toString(36).substring(2, 9);
            const firstW = Math.random() < 0.5;
            const white = firstW ? { id: socket.id, nick, rating } : { id: cand.socketId, nick: cand.nick, rating: cand.rating };
            const black = firstW ? { id: cand.socketId, nick: cand.nick, rating: cand.rating } : { id: socket.id, nick, rating };
            const { initialMs, incMs } = parseTimeControl(tc);

            rooms[roomId] = {
                roomId, timeControl: tc, white, black,
                wTime: initialMs, bTime: initialMs, incMs,
                turn: 'w', lastTick: Date.now(), finished: false
            };

            const wS = io.sockets.sockets.get(white.id);
            const bS = io.sockets.sockets.get(black.id);
            if (wS) wS.join(roomId);
            if (bS) bS.join(roomId);

            io.to(white.id).emit('game_started', { roomId, color: 'w', timeControl: tc, initialMs, incMs, opponent: black });
            io.to(black.id).emit('game_started', { roomId, color: 'b', timeControl: tc, initialMs, incMs, opponent: white });
        } else {
            waitingPlayers[tc] = { socketId: socket.id, nick, rating };
        }
    });

    socket.on('cancel_search', () => {
        for (const k in waitingPlayers) {
            if (waitingPlayers[k] && waitingPlayers[k].socketId === socket.id) delete waitingPlayers[k];
        }
    });

    socket.on('move', (data) => {
        const room = rooms[data.roomId];
        if (!room || room.finished) return;
        const now = Date.now();
        const elapsed = now - room.lastTick;

        if (room.turn === 'w' && socket.id === room.white.id) {
            room.wTime = Math.max(0, room.wTime - elapsed);
            if (room.wTime === 0) return finishRoom(room, 'b', 'timeout');
            room.wTime += room.incMs;
            room.turn = 'b';
        } else if (room.turn === 'b' && socket.id === room.black.id) {
            room.bTime = Math.max(0, room.bTime - elapsed);
            if (room.bTime === 0) return finishRoom(room, 'w', 'timeout');
            room.bTime += room.incMs;
            room.turn = 'w';
        } else return;

        room.lastTick = now;
        io.to(room.roomId).emit('move', { moveData: data.moveData, senderId: socket.id, wTime: room.wTime, bTime: room.bTime });
    });

    socket.on('resign', (roomId) => {
        const room = rooms[roomId];
        if (room && !room.finished) finishRoom(room, socket.id === room.white.id ? 'b' : 'w', 'resign');
    });

    socket.on('game_ended', ({ roomId, winner, reason }) => {
        const room = rooms[roomId];
        if (room && !room.finished) finishRoom(room, winner, reason);
    });

    socket.on('disconnect', () => {
        io.emit('online_count', io.engine.clientsCount);
        for (const k in waitingPlayers) {
            if (waitingPlayers[k] && waitingPlayers[k].socketId === socket.id) delete waitingPlayers[k];
        }
        for (const id in rooms) {
            const r = rooms[id];
            if (!r.finished && (r.white.id === socket.id || r.black.id === socket.id)) {
                finishRoom(r, r.white.id === socket.id ? 'b' : 'w', 'disconnect');
            }
        }
    });
});

function finishRoom(room, winner, reason) {
    if (room.finished) return;
    room.finished = true;
    io.to(room.roomId).emit('room_over', { winner, reason });
    setTimeout(() => delete rooms[room.roomId], 15000);
}

setInterval(() => {
    const now = Date.now();
    for (const id in rooms) {
        const r = rooms[id];
        if (r.finished) continue;
        const elapsed = now - r.lastTick;
        if (r.turn === 'w' && r.wTime - elapsed <= 0) { r.wTime = 0; finishRoom(r, 'b', 'timeout'); }
        else if (r.turn === 'b' && r.bTime - elapsed <= 0) { r.bTime = 0; finishRoom(r, 'w', 'timeout'); }
    }
}, 250);

const PORT = process.env.PORT || 3000;
http.listen(PORT, () => console.log('Server running on port ' + PORT));
