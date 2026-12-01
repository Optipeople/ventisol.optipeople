using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net.Sockets;
using System.Security.Cryptography;

namespace OptipeopleKmw.Ua
{
    // A failure of the OPC UA connection (TCP, secure channel, session) or of a whole service call.
    // StatusCode is the OPC UA status code when the server sent one, else 0.
    public class UaException : Exception
    {
        public readonly uint StatusCode;

        public UaException(string message) : base(message) { }

        public UaException(string message, uint statusCode) : base(message)
        {
            StatusCode = statusCode;
        }

        public UaException(string message, Exception inner) : base(message, inner)
        {
            UaException u = inner as UaException;
            if (u != null) StatusCode = u.StatusCode;
        }
    }

    // OPC UA TCP transport + secure channel with SecurityPolicy None (OPC 10000-6 sections 6.7 and 7.1).
    // One request at a time: the caller (UaClient) serialises every call under its own lock.
    // Sends HEL, OPN (issue/renew), MSG and CLO; receives ACK, ERR, OPN and MSG (chunk types C, F, A).
    internal sealed class UaChannel : IDisposable
    {
        public const string PolicyNone = "http://opcfoundation.org/UA/SecurityPolicy#None";

        // What we offer in HEL. The server answers with values that are <= these (its ACK).
        private const int OurReceiveBufferSize = 65536;
        private const int OurSendBufferSize = 65536;
        private const int OurMaxMessageSize = 16 * 1024 * 1024;
        private const int OurMaxChunkCount = 4096;

        private const uint OpenSecureChannelRequestId = 446;
        private const uint OpenSecureChannelResponseId = 449;
        private const uint CloseSecureChannelRequestId = 452;
        private const uint ServiceFaultId = 397;

        private TcpClient _tcp;
        private NetworkStream _stream;
        private string _endpointUrl;

        private int _sendChunkSize;       // max bytes per chunk we send (server's ReceiveBufferSize)
        private int _receiveChunkSize;    // max bytes per chunk the server sends (server's SendBufferSize)
        private uint _serverMaxMessageSize;
        private uint _serverMaxChunkCount;

        private uint _channelId;
        private uint _tokenId;
        private uint _revisedLifetimeMs;
        private Stopwatch _tokenAge = new Stopwatch();
        private uint _sendSeq;
        private uint _lastRecvSeq;
        private bool _haveRecvSeq;
        private uint _nextRequestId = 1;
        private int _renewals;

        public int RequestTimeoutMs = 10000;

        // Set when a failure may have left the byte stream out of step (partial chunk read or written, protocol error).
        // A request that timed out at a chunk boundary does not set it: late answers are skipped by request id.
        private bool _desynced;
        private bool _cleanTimeout;

        // True while the socket is open and in step, so one more request (CloseSession) can be tried on it.
        public bool Usable
        {
            get { return _stream != null && !_desynced; }
        }

        // Sets the request timeout and the socket timeouts (used for a short polite close).
        public void SetTimeouts(int ms)
        {
            RequestTimeoutMs = ms;
            TcpClient t = _tcp;
            if (t == null) return;
            try
            {
                t.ReceiveTimeout = ms;
                t.SendTimeout = ms;
            }
            catch (Exception)
            {
                // socket going away
            }
        }

        public uint RevisedLifetimeMs
        {
            get { return _revisedLifetimeMs; }
        }

        public int Renewals
        {
            get { return _renewals; }
        }

        public int SendChunkSize
        {
            get { return _sendChunkSize; }
        }

        public int ReceiveChunkSize
        {
            get { return _receiveChunkSize; }
        }

        public bool IsOpen
        {
            get { return _stream != null; }
        }

        // True when 75 % of the token lifetime has passed (spec: renew before it ends).
        public bool TokenNeedsRenewal
        {
            get { return _stream != null && _revisedLifetimeMs > 0 && _tokenAge.ElapsedMilliseconds >= (long)_revisedLifetimeMs * 3 / 4; }
        }

        public uint NextRequestId()
        {
            uint id = _nextRequestId++;
            if (_nextRequestId == 0) _nextRequestId = 1;
            return id;
        }

        // Parses opc.tcp://host:port[/path]. Port defaults to 4840.
        public static void ParseEndpoint(string url, out string host, out int port)
        {
            if (url == null || !url.StartsWith("opc.tcp://", StringComparison.OrdinalIgnoreCase))
                throw new UaException("endpoint url must start with opc.tcp:// (got '" + url + "')");
            string rest = url.Substring(10);
            int slash = rest.IndexOf('/');
            if (slash >= 0) rest = rest.Substring(0, slash);
            port = 4840;
            if (rest.StartsWith("[", StringComparison.Ordinal))
            {
                int close = rest.IndexOf(']');
                if (close < 0) throw new UaException("bad endpoint url '" + url + "'");
                host = rest.Substring(1, close - 1);
                rest = rest.Substring(close + 1);
                if (rest.StartsWith(":", StringComparison.Ordinal)) port = ParsePort(rest.Substring(1), url);
            }
            else
            {
                int colon = rest.LastIndexOf(':');
                if (colon >= 0)
                {
                    host = rest.Substring(0, colon);
                    port = ParsePort(rest.Substring(colon + 1), url);
                }
                else
                {
                    host = rest;
                }
            }
            if (host.Length == 0) throw new UaException("bad endpoint url '" + url + "' (no host)");
        }

        private static int ParsePort(string s, string url)
        {
            int p;
            if (!int.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out p) || p < 1 || p > 65535)
                throw new UaException("bad port in endpoint url '" + url + "'");
            return p;
        }

        // TCP connect, Hello/Acknowledge, OpenSecureChannel (Issue). Throws on any failure (and cleans up).
        public void Open(string endpointUrl, int timeoutMs, uint requestedLifetimeMs)
        {
            string host;
            int port;
            ParseEndpoint(endpointUrl, out host, out port);
            _endpointUrl = endpointUrl;
            try
            {
                _tcp = new TcpClient();
                IAsyncResult ar = _tcp.BeginConnect(host, port, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(timeoutMs))
                    throw new UaException("TCP connect to " + host + ":" + port + " timed out after " + timeoutMs + " ms");
                _tcp.EndConnect(ar);
                _tcp.NoDelay = true;
                _tcp.ReceiveTimeout = timeoutMs;
                _tcp.SendTimeout = timeoutMs;
                _stream = _tcp.GetStream();

                Hello();
                OpenSecureChannel(false, requestedLifetimeMs);
                _tcp.ReceiveTimeout = RequestTimeoutMs;
                _tcp.SendTimeout = RequestTimeoutMs;
            }
            catch
            {
                Abort();
                throw;
            }
        }

        private void Hello()
        {
            UaWriter w = new UaWriter();
            w.Ascii3("HEL");
            w.Byte((byte)'F');
            w.UInt32(0); // size, patched below
            w.UInt32(0); // protocol version
            w.UInt32(OurReceiveBufferSize);
            w.UInt32(OurSendBufferSize);
            w.UInt32(OurMaxMessageSize);
            w.UInt32(OurMaxChunkCount);
            w.String(_endpointUrl);
            byte[] msg = w.ToArray();
            PatchSize(msg);
            WriteAll(msg);

            string type;
            char chunk;
            byte[] body = ReadChunk(out type, out chunk);
            UaReader r = new UaReader(body);
            if (type == "ERR") throw ErrorMessage(r, "server refused Hello");
            if (type != "ACK") throw new UaException("expected ACK after Hello, got '" + type + "'");
            r.UInt32(); // protocol version
            uint serverReceive = r.UInt32();
            uint serverSend = r.UInt32();
            _serverMaxMessageSize = r.UInt32();
            _serverMaxChunkCount = r.UInt32();
            if (serverReceive < 8192 && serverReceive != 0) throw new UaException("server ReceiveBufferSize " + serverReceive + " is below the 8192 minimum");
            _sendChunkSize = (int)Math.Min((uint)OurSendBufferSize, serverReceive == 0 ? (uint)OurSendBufferSize : serverReceive);
            _receiveChunkSize = (int)Math.Min((uint)OurReceiveBufferSize, serverSend == 0 ? (uint)OurReceiveBufferSize : serverSend);
        }

        private static UaException ErrorMessage(UaReader r, string what)
        {
            uint code = r.UInt32();
            string reason = r.String();
            return new UaException(what + ": " + UaStatus.Name(code) + (string.IsNullOrEmpty(reason) ? "" : " (" + reason + ")"), code);
        }

        // Issue (renew=false) or renew the security token. SecurityMode None, no nonce, no certificates.
        public void OpenSecureChannel(bool renew, uint requestedLifetimeMs)
        {
            uint requestId = NextRequestId();
            UaWriter b = new UaWriter();
            b.NodeId(new UaNodeId(0, OpenSecureChannelRequestId));
            WriteRequestHeader(b, null, requestId, (uint)RequestTimeoutMs);
            b.UInt32(0);                   // client protocol version
            b.UInt32(renew ? 1u : 0u);     // SecurityTokenRequestType Issue / Renew
            b.UInt32(1);                   // MessageSecurityMode None
            b.ByteString(new byte[0]);     // client nonce (empty for None)
            b.UInt32(requestedLifetimeMs);
            SendChunks("OPN", b.ToArray(), requestId);

            string type;
            byte[] body = ReceiveMessage(requestId, out type);
            if (type != "OPN") throw new UaException("expected OPN response, got '" + type + "'");
            UaReader r = new UaReader(body);
            UaNodeId typeId = r.NodeId();
            if (typeId.Numeric == ServiceFaultId && typeId.Identifier == null)
            {
                uint fault = ReadResponseHeader(r);
                throw new UaException("OpenSecureChannel refused: " + UaStatus.Name(fault), fault);
            }
            if (typeId.Numeric != OpenSecureChannelResponseId || typeId.Identifier != null)
                throw new UaException("unexpected OpenSecureChannel response type " + typeId);
            uint status = ReadResponseHeader(r);
            if (UaStatus.IsBad(status)) throw new UaException("OpenSecureChannel failed: " + UaStatus.Name(status), status);
            r.UInt32(); // server protocol version
            uint channelId = r.UInt32();
            uint tokenId = r.UInt32();
            r.DateTime(); // created at (server clock; we time the token with our own clock)
            uint lifetime = r.UInt32();
            r.ByteString(); // server nonce
            if (renew && channelId != _channelId) throw new UaException("server changed the secure channel id on renew");
            _channelId = channelId;
            _tokenId = tokenId;
            _revisedLifetimeMs = lifetime;
            _tokenAge.Reset();
            _tokenAge.Start();
            if (renew) _renewals++;
        }

        // Writes a RequestHeader (OPC 10000-4 7.28). authToken = the encoded session token, or null.
        public static void WriteRequestHeader(UaWriter w, byte[] authToken, uint handle, uint timeoutHint)
        {
            w.RawNodeId(authToken);
            w.DateTime(DateTime.UtcNow);
            w.UInt32(handle);
            w.UInt32(0);          // return diagnostics: none
            w.String(null);       // audit entry id
            w.UInt32(timeoutHint);
            w.EmptyExtensionObject();
        }

        // Reads a ResponseHeader and returns its ServiceResult.
        public static uint ReadResponseHeader(UaReader r)
        {
            r.DateTime();
            r.UInt32(); // request handle
            uint status = r.UInt32();
            r.SkipDiagnosticInfo();
            r.StringArray();
            r.SkipExtensionObject();
            return status;
        }

        // Sends one service request (body = encoded type NodeId + request) and returns the response body.
        public byte[] Request(byte[] body, uint requestId)
        {
            SendChunks("MSG", body, requestId);
            string type;
            byte[] resp = ReceiveMessage(requestId, out type);
            if (type != "MSG") throw new UaException("expected MSG response, got '" + type + "'");
            return resp;
        }

        private void SendChunks(string msgType, byte[] body, uint requestId)
        {
            if (_stream == null) throw new UaException("secure channel is not open");
            byte[] secHeader;
            if (msgType == "OPN")
            {
                UaWriter h = new UaWriter();
                h.String(PolicyNone);
                h.ByteString(null); // sender certificate
                h.ByteString(null); // receiver certificate thumbprint
                secHeader = h.ToArray();
            }
            else
            {
                UaWriter h = new UaWriter();
                h.UInt32(_tokenId);
                secHeader = h.ToArray();
            }
            int overhead = 12 + secHeader.Length + 8; // message header + channel id, security header, sequence header
            int maxBody = _sendChunkSize - overhead;
            if (maxBody <= 0) throw new UaException("negotiated chunk size " + _sendChunkSize + " is too small");
            int chunks = Math.Max(1, (body.Length + maxBody - 1) / maxBody);
            if (msgType != "MSG" && chunks > 1) throw new UaException(msgType + " message does not fit in one chunk");
            if (_serverMaxChunkCount > 0 && chunks > _serverMaxChunkCount)
                throw new UaException("request needs " + chunks + " chunks, server accepts " + _serverMaxChunkCount + " (read fewer nodes per request)");
            if (_serverMaxMessageSize > 0 && body.Length > _serverMaxMessageSize)
                throw new UaException("request of " + body.Length + " bytes exceeds the server's max message size " + _serverMaxMessageSize + " (read fewer nodes per request)");

            int offset = 0;
            for (int i = 0; i < chunks; i++)
            {
                int n = Math.Min(maxBody, body.Length - offset);
                UaWriter w = new UaWriter();
                w.Ascii3(msgType);
                w.Byte(i == chunks - 1 ? (byte)'F' : (byte)'C');
                w.UInt32(0); // size, patched
                w.UInt32(_channelId);
                w.Raw(secHeader);
                w.UInt32(NextSequenceNumber());
                w.UInt32(requestId);
                byte[] head = w.ToArray();
                byte[] chunk = new byte[head.Length + n];
                Buffer.BlockCopy(head, 0, chunk, 0, head.Length);
                Buffer.BlockCopy(body, offset, chunk, head.Length, n);
                PatchSize(chunk);
                WriteAll(chunk);
                offset += n;
            }
        }

        private uint NextSequenceNumber()
        {
            // Spec: start below 1024, wrap to below 1024 before reaching UInt32.MaxValue - 1024.
            _sendSeq++;
            if (_sendSeq >= uint.MaxValue - 1024) _sendSeq = 1;
            return _sendSeq;
        }

        // Receives all chunks of the response to requestId. Chunks for other request ids (late answers) are dropped.
        // Any failure except a timeout at a chunk boundary marks the channel out of step (Usable = false).
        private byte[] ReceiveMessage(uint requestId, out string msgType)
        {
            _cleanTimeout = false;
            try
            {
                return ReceiveMessageCore(requestId, out msgType);
            }
            catch (Exception)
            {
                if (!_cleanTimeout) _desynced = true;
                throw;
            }
        }

        private byte[] ReceiveMessageCore(uint requestId, out string msgType)
        {
            Stopwatch sw = Stopwatch.StartNew();
            List<byte[]> parts = new List<byte[]>();
            long total = 0;
            while (true)
            {
                long left = RequestTimeoutMs - sw.ElapsedMilliseconds;
                if (left <= 0)
                {
                    _cleanTimeout = true;
                    throw new UaException("request timed out after " + RequestTimeoutMs + " ms", 0x800A0000);
                }
                // The socket waits at most the time left, so RequestTimeoutMs bounds the whole request.
                if (_tcp != null) _tcp.ReceiveTimeout = (int)Math.Max(1, left);
                string type;
                char chunkType;
                byte[] chunk = ReadChunk(out type, out chunkType);
                UaReader r = new UaReader(chunk);
                if (type == "ERR") throw ErrorMessage(r, "server closed the connection");
                if (type != "MSG" && type != "OPN") throw new UaException("unexpected message type '" + type + "'");
                uint channelId = r.UInt32();
                if (type == "OPN")
                {
                    string policy = r.String();
                    r.ByteString();
                    r.ByteString();
                    if (policy != PolicyNone) throw new UaException("server answered with security policy " + policy);
                }
                else
                {
                    if (channelId != _channelId) throw new UaException("message for unknown secure channel " + channelId);
                    r.UInt32(); // token id (old and new token both valid around a renewal)
                }
                uint seq = r.UInt32();
                uint reqId = r.UInt32();
                if (_haveRecvSeq && seq != _lastRecvSeq + 1 && !(seq < 1024 && _lastRecvSeq > uint.MaxValue - 2048))
                    throw new UaException("sequence number jumped from " + _lastRecvSeq + " to " + seq);
                _lastRecvSeq = seq;
                _haveRecvSeq = true;

                if (chunkType == 'A')
                {
                    if (reqId != requestId) continue;
                    uint code = r.UInt32();
                    string reason = r.String();
                    throw new UaException("server aborted the response: " + UaStatus.Name(code) + (string.IsNullOrEmpty(reason) ? "" : " (" + reason + ")"), code);
                }
                if (reqId != requestId)
                {
                    parts.Clear();
                    total = 0;
                    continue;
                }
                byte[] part = r.Bytes(r.Remaining);
                parts.Add(part);
                total += part.Length;
                if (total > OurMaxMessageSize) throw new UaException("response larger than " + OurMaxMessageSize + " bytes");
                if (parts.Count > OurMaxChunkCount) throw new UaException("response has more than " + OurMaxChunkCount + " chunks");
                if (chunkType == 'F')
                {
                    msgType = type;
                    if (parts.Count == 1) return parts[0];
                    byte[] all = new byte[total];
                    int o = 0;
                    foreach (byte[] p in parts)
                    {
                        Buffer.BlockCopy(p, 0, all, o, p.Length);
                        o += p.Length;
                    }
                    return all;
                }
                if (chunkType != 'C') throw new UaException("unknown chunk type '" + chunkType + "'");
            }
        }

        // Reads one chunk; returns the bytes after the 8-byte message header.
        private byte[] ReadChunk(out string type, out char chunkType)
        {
            byte[] head = ReadExact(8, true);
            type = new string(new char[] { (char)head[0], (char)head[1], (char)head[2] });
            chunkType = (char)head[3];
            uint size = (uint)(head[4] | (head[5] << 8) | (head[6] << 16) | (head[7] << 24));
            uint limit = (uint)Math.Max(_receiveChunkSize, OurReceiveBufferSize);
            if (size < 8 || size > limit) throw new UaException("bad chunk size " + size + " in '" + type + "' message");
            return ReadExact((int)size - 8);
        }

        private byte[] ReadExact(int n)
        {
            return ReadExact(n, false);
        }

        // boundary: the start of a chunk; a timeout before any byte of it arrived leaves the stream in step.
        private byte[] ReadExact(int n, bool boundary)
        {
            byte[] b = new byte[n];
            int got = 0;
            while (got < n)
            {
                int k;
                try
                {
                    k = _stream.Read(b, got, n - got);
                }
                catch (IOException e)
                {
                    SocketException se = e.InnerException as SocketException;
                    if (se != null && se.SocketErrorCode == SocketError.TimedOut)
                    {
                        if (boundary && got == 0) _cleanTimeout = true;
                        throw new UaException("no answer from the server within " + RequestTimeoutMs + " ms", 0x800A0000);
                    }
                    throw new UaException("connection lost: " + e.Message, e);
                }
                catch (ObjectDisposedException)
                {
                    throw new UaException("connection closed");
                }
                if (k <= 0) throw new UaException("server closed the connection");
                got += k;
            }
            return b;
        }

        private void WriteAll(byte[] b)
        {
            try
            {
                _stream.Write(b, 0, b.Length);
            }
            catch (IOException e)
            {
                _desynced = true;
                throw new UaException("connection lost while sending: " + e.Message, e);
            }
            catch (ObjectDisposedException)
            {
                _desynced = true;
                throw new UaException("connection closed");
            }
        }

        private static void PatchSize(byte[] msg)
        {
            uint n = (uint)msg.Length;
            msg[4] = (byte)n;
            msg[5] = (byte)(n >> 8);
            msg[6] = (byte)(n >> 16);
            msg[7] = (byte)(n >> 24);
        }

        public static byte[] RandomBytes(int n)
        {
            byte[] b = new byte[n];
            using (RandomNumberGenerator rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
            return b;
        }

        // Polite close: CloseSecureChannel (no response expected), then the socket.
        public void Close()
        {
            if (_stream != null)
            {
                try
                {
                    uint requestId = NextRequestId();
                    UaWriter b = new UaWriter();
                    b.NodeId(new UaNodeId(0, CloseSecureChannelRequestId));
                    WriteRequestHeader(b, null, requestId, 0);
                    SendChunks("CLO", b.ToArray(), requestId);
                }
                catch (Exception)
                {
                    // the connection is going away anyway
                }
            }
            Abort();
        }

        // Closes the socket without any message.
        public void Abort()
        {
            NetworkStream s = _stream;
            TcpClient t = _tcp;
            _stream = null;
            _tcp = null;
            if (s != null)
            {
                try { s.Close(); } catch (Exception) { }
            }
            if (t != null)
            {
                try { t.Close(); } catch (Exception) { }
            }
        }

        public void Dispose()
        {
            Close();
        }
    }
}
