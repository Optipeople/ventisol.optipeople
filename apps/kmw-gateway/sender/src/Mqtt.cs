using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;

namespace OptipeopleKmw.Sender
{
    /// <summary>
    /// Minimal MQTT 3.1.1 publisher for Azure IoT Hub (TLS 1.2, port 8883, QoS 1). It only ever connects to
    /// the hub host from the device connection string, publishes, and waits for the acknowledgement.
    /// Nothing is subscribed, so the hub never sends anything unasked.
    /// </summary>
    sealed class IotHubClient : IIotTransport
    {
        const int Port = 8883;
        const int TimeoutMs = 20000;
        const int KeepAliveSeconds = 240;
        const int TokenHours = 24;

        readonly string _host, _deviceId, _key;
        TcpClient _tcp;
        SslStream _ssl;
        ushort _packetId;
        DateTime _tokenExpiresUtc;
        public DateTime LastTrafficUtc { get; private set; }

        public IotHubClient(string host, string deviceId, string key)
        {
            _host = host;
            _deviceId = deviceId;
            _key = key;
            LastTrafficUtc = DateTime.MinValue;
        }

        public bool Connected { get { return _ssl != null; } }

        /// <summary>True when the access token is about to run out and the connection should be renewed.</summary>
        public bool TokenNearExpiry { get { return Connected && DateTime.UtcNow > _tokenExpiresUtc.AddMinutes(-10); } }

        public static string SasToken(string host, string deviceId, string key, DateTime expiresUtc)
        {
            string sr = Uri.EscapeDataString(host + "/devices/" + deviceId);
            long se = (long)(expiresUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds;
            string toSign = sr + "\n" + se.ToString(System.Globalization.CultureInfo.InvariantCulture);
            string sig;
            using (var h = new HMACSHA256(Convert.FromBase64String(key)))
                sig = Convert.ToBase64String(h.ComputeHash(Encoding.UTF8.GetBytes(toSign)));
            return "SharedAccessSignature sr=" + sr + "&sig=" + Uri.EscapeDataString(sig) + "&se=" +
                   se.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }

        /// <summary>Connects and logs in. Throws with a readable reason when it does not work.</summary>
        public void Connect()
        {
            Close();
            try
            {
                var tcp = new TcpClient();
                IAsyncResult ar = tcp.BeginConnect(_host, Port, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(TimeoutMs)) { tcp.Close(); throw new IOException("connect timed out"); }
                tcp.EndConnect(ar);
                tcp.NoDelay = true;
                tcp.ReceiveTimeout = TimeoutMs;
                tcp.SendTimeout = TimeoutMs;
                _tcp = tcp;

                // Default certificate validation (Windows trust store); never disabled.
                var ssl = new SslStream(tcp.GetStream(), false);
                ssl.AuthenticateAsClient(_host, null, SslProtocols.Tls12, false);
                ssl.ReadTimeout = TimeoutMs;
                ssl.WriteTimeout = TimeoutMs;
                _ssl = ssl;

                _tokenExpiresUtc = DateTime.UtcNow.AddHours(TokenHours);
                string user = _host + "/" + _deviceId + "/?api-version=2021-04-12";
                string pass = SasToken(_host, _deviceId, _key, _tokenExpiresUtc);

                var body = new List<byte>(512);
                AddString(body, "MQTT");
                body.Add(4);                 // protocol level 3.1.1
                body.Add(0xC2);              // user name + password + clean session
                body.Add((byte)(KeepAliveSeconds >> 8));
                body.Add((byte)(KeepAliveSeconds & 0xFF));
                AddString(body, _deviceId);  // client id
                AddString(body, user);
                AddString(body, pass);
                Send(0x10, body);

                byte[] ack;
                int type = ReadPacket(out ack);
                if (type != 0x20 || ack.Length < 2) throw new IOException("unexpected answer to connect (packet " + type.ToString("x2") + ")");
                if (ack[1] != 0) throw new IOException("the hub refused the login (code " + ack[1] + (ack[1] == 4 || ack[1] == 5 ? ": device id or key not accepted" : "") + ")");
                LastTrafficUtc = DateTime.UtcNow;
            }
            catch (Exception)
            {
                Close();
                throw;
            }
        }

        /// <summary>Publishes one message with QoS 1 and waits for the hub's acknowledgement. Throws when it fails.</summary>
        public void Publish(string payload)
        {
            if (!Connected) throw new IOException("not connected");
            try
            {
                string topic = "devices/" + _deviceId + "/messages/events/$.ct=application%2Fjson&$.ce=utf-8";
                _packetId++;
                if (_packetId == 0) _packetId = 1;
                var body = new List<byte>(payload.Length + 128);
                AddString(body, topic);
                body.Add((byte)(_packetId >> 8));
                body.Add((byte)(_packetId & 0xFF));
                body.AddRange(Encoding.UTF8.GetBytes(payload));
                Send(0x32, body);            // PUBLISH, QoS 1, not retained

                for (int i = 0; i < 5; i++)
                {
                    byte[] ack;
                    int type = ReadPacket(out ack);
                    if (type == 0x40 && ack.Length >= 2 && ((ack[0] << 8) | ack[1]) == _packetId)
                    {
                        LastTrafficUtc = DateTime.UtcNow;
                        return;
                    }
                }
                throw new IOException("no acknowledgement from the hub");
            }
            catch (Exception)
            {
                Close();
                throw;
            }
        }

        /// <summary>Keeps an idle connection alive. Throws when the connection is gone.</summary>
        public void Ping()
        {
            if (!Connected) throw new IOException("not connected");
            try
            {
                Send(0xC0, new List<byte>(0));
                byte[] ack;
                int type = ReadPacket(out ack);
                if (type != 0xD0) throw new IOException("unexpected answer to ping");
                LastTrafficUtc = DateTime.UtcNow;
            }
            catch (Exception)
            {
                Close();
                throw;
            }
        }

        public void Close()
        {
            if (_ssl != null)
            {
                try { _ssl.Write(new byte[] { 0xE0, 0x00 }); _ssl.Flush(); } catch (Exception) { }
                try { _ssl.Dispose(); } catch (Exception) { }
                _ssl = null;
            }
            if (_tcp != null)
            {
                try { _tcp.Close(); } catch (Exception) { }
                _tcp = null;
            }
        }

        public void Dispose() { Close(); }

        static void AddString(List<byte> to, string s)
        {
            byte[] b = Encoding.UTF8.GetBytes(s);
            if (b.Length > 65535) throw new IOException("text too long for MQTT");
            to.Add((byte)(b.Length >> 8));
            to.Add((byte)(b.Length & 0xFF));
            to.AddRange(b);
        }

        void Send(byte header, List<byte> body)
        {
            var packet = new List<byte>(body.Count + 5);
            packet.Add(header);
            int len = body.Count;
            do
            {
                byte d = (byte)(len % 128);
                len /= 128;
                if (len > 0) d |= 0x80;
                packet.Add(d);
            } while (len > 0);
            packet.AddRange(body);
            byte[] bytes = packet.ToArray();
            _ssl.Write(bytes, 0, bytes.Length);
            _ssl.Flush();
        }

        int ReadPacket(out byte[] body)
        {
            int header = ReadByte();
            int len = 0, shift = 0;
            while (true)
            {
                int d = ReadByte();
                len |= (d & 0x7F) << shift;
                if ((d & 0x80) == 0) break;
                shift += 7;
                if (shift > 21) throw new IOException("bad packet length");
            }
            if (len > 1024 * 1024) throw new IOException("unexpectedly large packet");
            body = new byte[len];
            int got = 0;
            while (got < len)
            {
                int n = _ssl.Read(body, got, len - got);
                if (n <= 0) throw new IOException("connection closed by the hub");
                got += n;
            }
            return header & 0xF0;
        }

        int ReadByte()
        {
            int b = _ssl.ReadByte();
            if (b < 0) throw new IOException("connection closed by the hub");
            return b;
        }
    }
}
