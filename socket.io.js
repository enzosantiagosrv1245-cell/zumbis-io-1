// Minimal socket.io client shim for local offline/dev use
// Provides a lightweight EventEmitter and a global `io()` function
(function(global){
    class Emitter {
        constructor(){ this._events = Object.create(null); }
        on(ev, fn){ (this._events[ev] = this._events[ev]||[]).push(fn); return this; }
        off(ev, fn){ if(!ev) { this._events = Object.create(null); return this; } const arr = this._events[ev]; if(!arr) return this; if(!fn){ delete this._events[ev]; return this; } const i = arr.indexOf(fn); if(i!==-1) arr.splice(i,1); return this; }
        once(ev, fn){ const wrap = (...args)=>{ this.off(ev, wrap); fn.apply(this,args); }; wrap._origin = fn; return this.on(ev, wrap); }
        emit(ev, ...args){ const arr = this._events[ev]; if(arr) arr.slice().forEach(f=>{ try{ f.apply(this,args); }catch(e){ console.error(e); } }); return this; }
        listeners(ev){ return (this._events[ev]||[]).slice(); }
    }

    function createStubSocket(){
        const s = new Emitter();
        s.connected = false;
        s.id = null;
        s.connect = s.open = function(){ s.connected = true; s.id = 'local-' + Math.random().toString(36).substr(2,8); setTimeout(()=>s.emit('connect'),0); return s; };
        s.disconnect = s.close = function(){ if(s.connected){ s.connected = false; setTimeout(()=>s.emit('disconnect','client'),0); } return s; };
        s.send = function(...args){ s.emit('message', ...args); return s; };
        s.emitWithAck = function(ev, ...args){ return new Promise((resolve)=>{ s.emit(ev, ...args); resolve(); }); };
        s.emit = function(ev, ...args){ // support both emit(event, data...) and raw
            Emitter.prototype.emit.call(s, ev, ...args);
            return s;
        };
        s.onAny = s.onAnyOutgoing = function(){ return s; };
        s.prependAny = s.prependAnyOutgoing = function(){ return s; };
        s.removeListener = function(ev, fn){ return s.off(ev, fn); };
        return s;
    }

    function io(){
        if(!global.__local_socket__) global.__local_socket__ = createStubSocket();
        // auto-connect like socket.io client
        const sock = global.__local_socket__;
        if(!sock.connected) sock.connect();
        return sock;
    }

    io.connect = io;
    io.Manager = function(){ throw new Error('Manager not implemented in shim'); };
    io.Socket = function(){ throw new Error('Socket not implemented in shim'); };

    // expose
    global.io = io;
    if(typeof module !== 'undefined' && module.exports) module.exports = io;
})(typeof window !== 'undefined' ? window : globalThis);