using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;

namespace OptipeopleKmw.Ua
{
    // Minimal READ-ONLY OPC UA client: SecurityPolicy None, anonymous identity, binary over TCP.
    // Services used: OpenSecureChannel, CreateSession, ActivateSession, Read, CloseSession, CloseSecureChannel.
    // There is deliberately no Write, Call, or any other state-changing service in this code (README hard rule).
    //
    // Usage: set the options, Connect(url, timeoutMs), then Read(...) as often as needed, Dispose() at the end.
    // Thread-safe: calls are serialised. A background timer renews the secure channel token before 75 % of its
    // lifetime and, when the client has been idle, reads the server time (i=2258) so the session never times out.
    // Any connection failure marks the client broken: Read throws UaException; the caller disposes it and makes
    // a new UaClient. When the socket is still in step (e.g. a request timed out, or the server answered with a bad
    // status), the session is closed politely first (at most CloseTimeoutMs), so sessions do not pile up on the
    // S7 until its 30 s session timeout.
    public sealed class UaClient : INodeReader
    {
        private const uint CreateSessionRequestId = 461;
        private const uint CreateSessionResponseId = 464;
        private const uint ActivateSessionRequestId = 467;
        private const uint ActivateSessionResponseId = 470;
        private const uint CloseSessionRequestId = 473;
        private const uint CloseSessionResponseId = 476;
        private const uint ReadRequestId = 631;
        private const uint ReadResponseId = 634;
        private const uint ServiceFaultId = 397;
        private const uint AnonymousIdentityTokenBinaryId = 321;

        public const uint AttributeValue = 13;
        public const uint BadNodeIdInvalid = 0x80330000;
        public const string ServerCurrentTimeNodeId = "i=2258";

        // ---- options (set before Connect) ----

        // Max node ids per Read request (README: at most 100).
        public int MaxNodesPerRead = 100;
        // Timeout for one request/response round trip.
        public int RequestTimeoutMs = 10000;
        // Session timeout we ask for. The S7-1500 grants at most 30 s.
        public double RequestedSessionTimeoutMs = 30000;
        // Secure channel token lifetime we ask for; renewed at 75 %.
        public uint RequestedChannelLifetimeMs = 3600000;
        // Keep-alive read after this much idle time; 0 = a third of the revised session timeout (max 10 s).
        public int KeepAliveIntervalMs = 0;
        // Longest wait for the polite CloseSession when dropping the connection (Dispose or a failed request).
        public int CloseTimeoutMs = 2000;
        public string SessionName = "OptipeopleKmwCollector";
        public string ApplicationUri = "urn:optipeople:kmw-gateway";
        public string ApplicationName = "Optipeople KMW gateway (read only)";

        // ---- state ----

        private readonly object _sync = new object();
        private UaChannel _channel;
        private byte[] _authToken;
        private string _endpointUrl;
        private double _revisedSessionTimeoutMs;
        private string _anonymousPolicyId;
        private Exception _fault;
        private bool _disposed;
        private Timer _timer;
        private readonly Stopwatch _idle = new Stopwatch();
        private int _keepAlives;
        private bool _sessionClosed;

        public string EndpointUrl
        {
            get { return _endpointUrl; }
        }

        public bool IsConnected
        {
            get { return _channel != null && _channel.IsOpen && _fault == null && !_disposed; }
        }

        public double RevisedSessionTimeoutMs
        {
            get { return _revisedSessionTimeoutMs; }
        }

        public uint RevisedChannelLifetimeMs
        {
            get { return _channel == null ? 0 : _channel.RevisedLifetimeMs; }
        }

        public int ChannelRenewals
        {
            get { return _channel == null ? 0 : _channel.Renewals; }
        }

        public int KeepAliveReads
        {
            get { return _keepAlives; }
        }

        // True once the server confirmed CloseSession (Dispose, or a failure that left the socket in step).
        public bool SessionClosed
        {
            get { return _sessionClosed; }
        }

        public string AnonymousPolicyId
        {
            get { return _anonymousPolicyId; }
        }

        // Negotiated chunk sizes (send = what the server accepts per chunk).
        public int SendChunkSize
        {
            get { return _channel == null ? 0 : _channel.SendChunkSize; }
        }

        public int ReceiveChunkSize
        {
            get { return _channel == null ? 0 : _channel.ReceiveChunkSize; }
        }

        // The reason the client is broken, or null.
        public Exception Fault
        {
            get { return _fault; }
        }

        // Opens the secure channel and an anonymous session. Throws UaException with a clear message on failure.
        public void Connect(string endpointUrl, int timeoutMs)
        {
            lock (_sync)
            {
                if (_disposed) throw new ObjectDisposedException("UaClient");
                if (_channel != null) throw new InvalidOperationException("UaClient.Connect may be called only once; make a new UaClient to reconnect");
                if (MaxNodesPerRead < 1) throw new ArgumentException("MaxNodesPerRead must be >= 1");
                _endpointUrl = endpointUrl;
                _channel = new UaChannel();
                _channel.RequestTimeoutMs = RequestTimeoutMs;
                try
                {
                    _channel.Open(endpointUrl, timeoutMs, RequestedChannelLifetimeMs);
                    CreateSession();
                    ActivateSession();
                }
                catch (Exception e)
                {
                    _fault = e;
                    Drop();   // closes a session already created (ActivateSession failed or timed out)
                    throw new UaException("Cannot connect to " + endpointUrl + ": " + e.Message, e);
                }
                _idle.Restart();
                _timer = new Timer(OnTimer, null, 1000, 1000);
            }
        }

        // INodeReader.Read. Result[i] belongs to nodeIds[i]; see INodeReader for the value types.
        public object[] Read(IList<string> nodeIds)
        {
            if (nodeIds == null) throw new ArgumentNullException("nodeIds");
            object[] result = new object[nodeIds.Count];
            List<int> index = new List<int>(nodeIds.Count);
            List<UaNodeId> ids = new List<UaNodeId>(nodeIds.Count);
            for (int i = 0; i < nodeIds.Count; i++)
            {
                UaNodeId id = UaNodeId.TryParse(nodeIds[i]);
                if (id == null)
                {
                    result[i] = new NodeError(BadNodeIdInvalid, "cannot parse node id '" + nodeIds[i] + "'");
                    continue;
                }
                index.Add(i);
                ids.Add(id);
            }
            lock (_sync)
            {
                EnsureUsable();
                _channel.RequestTimeoutMs = RequestTimeoutMs;   // may be changed after Connect
                try
                {
                    MaintainChannel();
                    for (int start = 0; start < ids.Count; start += MaxNodesPerRead)
                    {
                        int count = Math.Min(MaxNodesPerRead, ids.Count - start);
                        object[] values = ReadBatch(ids, start, count);
                        for (int k = 0; k < count; k++) result[index[start + k]] = values[k];
                    }
                }
                catch (Exception e)
                {
                    throw Broken(e);
                }
            }
            return result;
        }

        private void EnsureUsable()
        {
            if (_disposed) throw new ObjectDisposedException("UaClient");
            if (_channel == null) throw new InvalidOperationException("UaClient is not connected");
            if (_fault != null) throw new UaException("connection to " + _endpointUrl + " is broken: " + _fault.Message, _fault);
        }

        // Marks the client broken, drops the connection, and returns the exception to throw.
        private UaException Broken(Exception e)
        {
            if (_fault == null) _fault = e;
            Drop();
            UaException u = e as UaException;
            if (u != null && u.Message.StartsWith("connection to ", StringComparison.Ordinal)) return u;
            return new UaException("connection to " + _endpointUrl + " failed: " + e.Message, e);
        }

        private object[] ReadBatch(List<UaNodeId> ids, int start, int count)
        {
            uint handle = _channel.NextRequestId();
            UaWriter w = BeginRequest(ReadRequestId, handle);
            w.Double(0);      // maxAge: 0 = current value from the device
            w.UInt32(3);      // TimestampsToReturn Neither
            w.Int32(count);
            for (int k = 0; k < count; k++)
            {
                w.NodeId(ids[start + k]);
                w.UInt32(AttributeValue);
                w.String(null);   // index range
                w.UInt16(0);      // data encoding (QualifiedName null)
                w.String(null);
            }
            uint status;
            UaReader r = Call(w, handle, ReadResponseId, out status);
            object[] values = new object[count];
            if (UaStatus.IsBad(status))
            {
                if (!IsPerRequestError(status)) throw new UaException("Read failed: " + UaStatus.Name(status), status);
                // The request was refused but the session is fine: every node of this batch gets the error.
                for (int k = 0; k < count; k++) values[k] = new NodeError(status, "Read refused: " + UaStatus.Name(status));
                return values;
            }
            int n = r.Int32();
            if (n != count) throw new UaException("Read returned " + n + " results for " + count + " nodes");
            for (int k = 0; k < count; k++) values[k] = r.DataValue();
            _idle.Restart();
            return values;
        }

        // Service results that mean "this request is not acceptable" rather than "the session/channel is gone".
        private static bool IsPerRequestError(uint status)
        {
            switch (status & 0xFFFF0000u)
            {
                case 0x80100000: // BadTooManyOperations
                case 0x800F0000: // BadNothingToDo
                case 0x80B80000: // BadRequestTooLarge
                case 0x80B90000: // BadResponseTooLarge
                case 0x80080000: // BadEncodingLimitsExceeded
                case 0x80330000: // BadNodeIdInvalid
                case 0x80340000: // BadNodeIdUnknown
                case 0x80700000: // BadMaxAgeInvalid
                case 0x806B0000: // BadTimestampsToReturnInvalid
                    return true;
                default:
                    return false;
            }
        }

        private UaWriter BeginRequest(uint typeId, uint handle)
        {
            UaWriter w = new UaWriter();
            w.NodeId(new UaNodeId(0, typeId));
            UaChannel.WriteRequestHeader(w, _authToken, handle, (uint)RequestTimeoutMs);
            return w;
        }

        // Sends the request, decodes the response type and header. ServiceFault -> UaException.
        // serviceResult: the header's ServiceResult (the caller decides what a Bad one means).
        private UaReader Call(UaWriter request, uint handle, uint expectedResponseId, out uint serviceResult)
        {
            byte[] body = _channel.Request(request.ToArray(), handle);
            UaReader r = new UaReader(body);
            UaNodeId type = r.NodeId();
            if (type.Identifier != null || type.Namespace != 0) throw new UaException("unexpected response type " + type);
            if (type.Numeric == ServiceFaultId)
            {
                serviceResult = UaChannel.ReadResponseHeader(r);
                if (IsPerRequestError(serviceResult)) return r;
                throw new UaException("server answered ServiceFault " + UaStatus.Name(serviceResult), serviceResult);
            }
            if (type.Numeric != expectedResponseId) throw new UaException("unexpected response type i=" + type.Numeric + " (expected i=" + expectedResponseId + ")");
            serviceResult = UaChannel.ReadResponseHeader(r);
            return r;
        }

        private void CreateSession()
        {
            uint handle = _channel.NextRequestId();
            UaWriter w = BeginRequest(CreateSessionRequestId, handle);
            // ApplicationDescription
            w.String(ApplicationUri);
            w.String(ApplicationUri);         // product uri
            w.LocalizedText(ApplicationName);
            w.UInt32(1);                      // ApplicationType Client
            w.String(null);                   // gateway server uri
            w.String(null);                   // discovery profile uri
            w.Int32(0);                       // discovery urls: empty
            w.String(null);                   // server uri
            w.String(_endpointUrl);
            w.String(SessionName);
            w.ByteString(UaChannel.RandomBytes(32)); // client nonce (some servers want one even for None)
            w.ByteString(null);               // client certificate
            w.Double(RequestedSessionTimeoutMs);
            w.UInt32(0);                      // max response message size: no limit beyond the channel's

            uint status;
            UaReader r = Call(w, handle, CreateSessionResponseId, out status);
            if (UaStatus.IsBad(status)) throw new UaException("CreateSession failed: " + UaStatus.Name(status), status);
            r.NodeId();                      // session id
            _authToken = r.RawNodeId();      // authentication token, sent back as is
            _revisedSessionTimeoutMs = r.Double();
            r.ByteString();                  // server nonce
            r.ByteString();                  // server certificate
            _anonymousPolicyId = null;
            try
            {
                _anonymousPolicyId = FindAnonymousPolicy(r);
            }
            catch (UaDecodeException)
            {
                // Endpoint list not decodable: use the common default below.
            }
            if (string.IsNullOrEmpty(_anonymousPolicyId)) _anonymousPolicyId = "Anonymous";
        }

        // Reads ServerEndpoints and returns the PolicyId of the anonymous token on the None/None endpoint
        // (or on any endpoint if None has none).
        private static string FindAnonymousPolicy(UaReader r)
        {
            string best = null, any = null;
            int n = r.Int32();
            for (int i = 0; i < n; i++)
            {
                r.String();                  // endpoint url
                r.String();                  // application uri
                r.String();                  // product uri
                r.LocalizedText();           // application name
                r.Int32();                   // application type
                r.String();                  // gateway server uri
                r.String();                  // discovery profile uri
                r.StringArray();             // discovery urls
                r.ByteString();              // server certificate
                int mode = r.Int32();
                string policy = r.String();
                int m = r.Int32();
                for (int k = 0; k < m; k++)
                {
                    string policyId = r.String();
                    int tokenType = r.Int32();
                    r.String();              // issued token type
                    r.String();              // issuer endpoint url
                    r.String();              // security policy uri
                    if (tokenType != 0) continue;
                    if (any == null) any = policyId;
                    if (best == null && mode == 1 && policy == UaChannel.PolicyNone) best = policyId;
                }
                r.String();                  // transport profile uri
                r.Byte();                    // security level
            }
            return best ?? any;
        }

        private void ActivateSession()
        {
            uint handle = _channel.NextRequestId();
            UaWriter w = BeginRequest(ActivateSessionRequestId, handle);
            w.String(null);                  // client signature: algorithm
            w.ByteString(null);              //                   signature
            w.Int32(0);                      // client software certificates: empty
            w.Int32(0);                      // locale ids: empty
            // UserIdentityToken = ExtensionObject(AnonymousIdentityToken { PolicyId })
            UaWriter token = new UaWriter();
            token.String(_anonymousPolicyId);
            byte[] tokenBody = token.ToArray();
            w.NodeId(new UaNodeId(0, AnonymousIdentityTokenBinaryId));
            w.Byte(1);
            w.Int32(tokenBody.Length);
            w.Raw(tokenBody);
            w.String(null);                  // user token signature: algorithm
            w.ByteString(null);              //                       signature

            uint status;
            UaReader r = Call(w, handle, ActivateSessionResponseId, out status);
            if (UaStatus.IsBad(status))
                throw new UaException("ActivateSession (anonymous, policy '" + _anonymousPolicyId + "') failed: " + UaStatus.Name(status), status);
        }

        // Renews the channel token when due. Called under _sync.
        private void MaintainChannel()
        {
            if (_channel.TokenNeedsRenewal) _channel.OpenSecureChannel(true, RequestedChannelLifetimeMs);
        }

        private int EffectiveKeepAliveMs()
        {
            if (KeepAliveIntervalMs > 0) return KeepAliveIntervalMs;
            double t = _revisedSessionTimeoutMs / 3;
            if (t <= 0 || t > 10000) t = 10000;
            if (t < 500) t = 500;
            return (int)t;
        }

        private void OnTimer(object state)
        {
            if (!Monitor.TryEnter(_sync)) return; // a request is running: that keeps the session alive anyway
            try
            {
                if (_disposed || _fault != null || _channel == null) return;
                MaintainChannel();
                if (_idle.ElapsedMilliseconds >= EffectiveKeepAliveMs())
                {
                    List<UaNodeId> one = new List<UaNodeId>();
                    one.Add(UaNodeId.TryParse(ServerCurrentTimeNodeId));
                    ReadBatch(one, 0, 1);
                    _keepAlives++;
                }
            }
            catch (Exception e)
            {
                Broken(e);
            }
            finally
            {
                Monitor.Exit(_sync);
            }
        }

        // Drops the connection. Called under _sync. When the socket is still in step: CloseSession (short timeout),
        // CloseSecureChannel, socket; otherwise just the socket. Never throws, never waits much longer than
        // CloseTimeoutMs.
        private void Drop()
        {
            if (_channel == null) return;
            if (_channel.Usable && _authToken != null)
            {
                try
                {
                    int ms = Math.Max(100, CloseTimeoutMs);
                    _channel.SetTimeouts(ms);
                    uint handle = _channel.NextRequestId();
                    UaWriter w = new UaWriter();
                    w.NodeId(new UaNodeId(0, CloseSessionRequestId));
                    UaChannel.WriteRequestHeader(w, _authToken, handle, (uint)ms);
                    w.Boolean(true); // delete subscriptions (we have none)
                    uint status;
                    Call(w, handle, CloseSessionResponseId, out status);
                    if (!UaStatus.IsBad(status)) _sessionClosed = true;
                }
                catch (Exception)
                {
                    // closing anyway
                }
            }
            if (_channel.Usable) _channel.Close();
            else _channel.Abort();
        }

        // Polite close: CloseSession, CloseSecureChannel, socket. Never throws.
        public void Dispose()
        {
            Timer t;
            lock (_sync)
            {
                if (_disposed) return;
                _disposed = true;
                t = _timer;
                _timer = null;
                Drop();
            }
            if (t != null) t.Dispose();
        }
    }
}
