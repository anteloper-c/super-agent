using System;
using System.IO;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;
using System.Threading;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using System.Text;

using System.Text.RegularExpressions;

class App : ApplicationContext {
 public sealed class Instance {
   public string id {get;set;}
   public string name {get;set;}
   public string root {get;set;}
   public string desktopRoot {get;set;}
   public string pwsh {get;set;}
   public string profile {get;set;}
   public string node {get;set;}
   public int port {get;set;}
   public string pinsSha256 {get;set;}
   public bool legacy {get;set;}
   public override string ToString(){return name+"  ·  "+id;}
 }
 static readonly string Home=AppDomain.CurrentDomain.BaseDirectory;
 static Instance[] instances;
 static string Id,registryHash;
 Instance current;
 string Root {get{return current.root;}}
 string Control {get{return Path.Combine(Root,"control")+Path.DirectorySeparatorChar;}}
 static string LocalPath(string path){
   if(String.IsNullOrWhiteSpace(path)||!Regex.IsMatch(path,@"^[A-Za-z]:\\")||
      path.IndexOfAny(Path.GetInvalidPathChars())>=0||path.IndexOf(':',2)>=0||
      !String.Equals(Path.GetFullPath(path),path,StringComparison.OrdinalIgnoreCase)||
      path.EndsWith(@"\")||Regex.IsMatch(path,@"[. ](\\|$)"))throw new InvalidDataException();
   return path;
 }
 static void LoadInstances(){
   var file=Path.Combine(Home,"instances.json");
   var settings=File.ReadAllBytes(file);
   using(var sha=System.Security.Cryptography.SHA256.Create())registryHash=BitConverter.ToString(sha.ComputeHash(settings)).Replace("-","");
   instances=Json.Deserialize<Instance[]>(Encoding.UTF8.GetString(settings).TrimStart('\uFEFF'));
   if(instances==null||instances.Length==0)throw new InvalidDataException();
   var ids=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
   var roots=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
   var ports=new HashSet<int>();
   foreach(var item in instances){
     if(!Regex.IsMatch(item.id??"", @"\A[a-z0-9][a-z0-9-]{0,39}\z")||
        !Regex.IsMatch(item.profile??"", @"\A[a-z0-9][a-z0-9-]{0,62}\z")||
        String.IsNullOrWhiteSpace(item.name)||item.name.Length>60||item.port<1024||item.port>65535||
        !ids.Add(item.id)||!roots.Add(LocalPath(item.root))||!ports.Add(item.port))throw new InvalidDataException();
     LocalPath(item.desktopRoot);
     if(!String.Equals(Path.GetFileName(LocalPath(item.pwsh)),"pwsh.exe",StringComparison.OrdinalIgnoreCase))throw new InvalidDataException();
     if(!String.IsNullOrEmpty(item.node))LocalPath(item.node);
     if(!item.legacy && !Regex.IsMatch(item.pinsSha256??"", @"\A[0-9a-fA-F]{64}\z"))throw new InvalidDataException();
     if(item.legacy && (item.port!=13080 || !String.Equals(item.root,@"D:\Projects\Super-agent-Instance",StringComparison.OrdinalIgnoreCase)))throw new InvalidDataException();
   }
   // Scope second-launch events to this installed manager, never to a selected row.
   using(var sha=System.Security.Cryptography.SHA256.Create())
     Id=@"Local\SuperAgent_"+BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(file.ToUpperInvariant())),0,12).Replace("-","")+"_";
 }
 static string[] Actions={"status","start","stop","pause","resume","panel","tray"};
 static readonly JavaScriptSerializer Json=new JavaScriptSerializer();
 static long Now {get{return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();}}
 [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
 static Icon Mark(Color color,string kind) {
  using(var bmp=new Bitmap(48,48))using(var g=Graphics.FromImage(bmp)){
   g.SmoothingMode=SmoothingMode.AntiAlias;
   using(var b=new SolidBrush(color)){g.FillEllipse(b,1,1,46,46);}
   if(kind=="start")g.FillPolygon(Brushes.White,new[]{new Point(18,12),new Point(37,24),new Point(18,36)});
   else if(kind=="stop")g.FillRectangle(Brushes.White,15,15,18,18);
   else if(kind=="panel"){using(var p=new Pen(Color.White,3)){g.DrawRectangle(p,11,14,26,20);g.DrawLine(p,11,20,37,20);g.DrawLine(p,20,20,20,34);}}
   else using(var pen=new Pen(Color.White,5)){pen.StartCap=LineCap.Round;pen.EndCap=LineCap.Round;pen.LineJoin=LineJoin.Round;g.DrawLines(pen,new[]{new Point(31,13),new Point(17,13),new Point(14,20),new Point(33,27),new Point(30,35),new Point(16,35)});}
   var ptr=bmp.GetHicon();try{return (Icon)Icon.FromHandle(ptr).Clone();}finally{DestroyIcon(ptr);}
  }
 }
 static readonly Color Teal=Color.FromArgb(0,137,109),Amber=Color.FromArgb(202,124,5),Red=Color.FromArgb(191,61,57),Slate=Color.FromArgb(81,99,120),Blue=Color.FromArgb(0,112,95);
 [STAThread] static void Main(string[] args){
  var action=args.Length==0?"status":args[0];
  if(action=="icons"){
   foreach(string key in new[]{"start","stop","panel","status"}){
    using(var i=Mark(key=="start"?Teal:key=="stop"?Red:key=="panel"?Blue:Slate,key))
    using(var file=File.Create(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,key+".ico")))i.Save(file);
   } return;
  }
  try{LoadInstances();}
  catch{MessageBox.Show("请检查程序目录下的 instances.json。实例标识、根目录和端口必须唯一。","Super-agent",MessageBoxButtons.OK,MessageBoxIcon.Warning);return;}
  if(action=="preview" && args.Length==2){
    Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);
    var ui=new App("preview");ui.win.ShowInTaskbar=false;ui.win.Opacity=0;ui.win.Show();ui.win.PerformLayout();ui.win.Update();
    using(var b=new Bitmap(ui.win.Width,ui.win.Height)){ui.win.DrawToBitmap(b, new Rectangle(0,0,b.Width,b.Height));b.Save(args[1],System.Drawing.Imaging.ImageFormat.Png);}
    ui.win.Dispose();ui.tray.Dispose();return;
  }
  if(Array.IndexOf(Actions, action)<0)return;
  if(instances.Length>1 && action!="tray")action="status";
  bool first;
  using(var mutex=new Mutex(true,Id+"UI",out first)){
   if(!first){
    for(int n=0;n<20;n++)try{using(var s=EventWaitHandle.OpenExisting(Id+action))s.Set();return;}catch(WaitHandleCannotBeOpenedException){Thread.Sleep(100);}
    return;
   }
   Application.EnableVisualStyles();
   Application.SetCompatibleTextRenderingDefault(false);
   Application.Run(new App(action));
  }
 }
 Dictionary<string,EventWaitHandle> events=new Dictionary<string,EventWaitHandle>();
 Dictionary<Color,Icon> icons=new Dictionary<Color,Icon>();
 NotifyIcon tray=new NotifyIcon();
 System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer();
 Form win=new Form();
 Label title, details, caption, badge, account, model, runtime;
 Label[] values=new Label[4];
 bool desktop;
 float scale=1f;
 Button start, stop, pause, panel;
 ToolStripMenuItem startItem, stopItem, pauseItem, panelItem;
 bool live, valid, draining, held, quitting, starting, uncertain;
 int pid;
 long generation,startedLocal,stopSent,webSent;
 bool webEnabled;
 string phase="",last="";
 Label endpoint;
 void SelectInstance(Instance item){
   current=item;
   generation=startedLocal=stopSent=webSent=0;
   phase=last="";pid=0;live=valid=draining=held=starting=uncertain=desktop=webEnabled=false;
   endpoint.Text="127.0.0.1:"+current.port;
   win.Text="Super-agent  ·  "+current.name;
   Refresh();
 }
 static Dictionary<string,object> Read(string path){return Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(path));}
 static string Get(Dictionary<string,object> d,string k){return d!=null&&d.ContainsKey(k)?Convert.ToString(d[k]):"";}
 static long Num(Dictionary<string,object> d,string k){long n;long.TryParse(Get(d,k),out n);return n;}
 static readonly Color Ink=Color.FromArgb(24,39,56),Muted=Color.FromArgb(72,91,112),Line=Color.FromArgb(222,228,235),Bg=Color.FromArgb(245,248,251);
 int U(int a){return (int)Math.Round(a*scale);}
 Font FontAt(float size,bool bold){return new Font("Microsoft YaHei UI",size*scale,bold?FontStyle.Bold:FontStyle.Regular,GraphicsUnit.Pixel);}
 Label TextAt(string text,int x,int y,int w,int h,float size,Color color,bool bold){
   var label=new Label{AutoSize=false,Text=text,Left=U(x),Top=U(y),Width=U(w),Height=U(h),Font=FontAt(size,bold),ForeColor=color,TextAlign=ContentAlignment.MiddleLeft,AutoEllipsis=true,UseMnemonic=false};
   win.Controls.Add(label);return label;
 }
 void Rule(int x,int y,int w,int h){TextAt("",x,y,w,h,12,Ink,false).BackColor=Line;}
 Button ButtonAt(string name,int x,int width,Color color,bool primary,Action act){
   var b=new Button{Text=name,Left=U(x),Top=U(386),Width=U(width),Height=U(44),FlatStyle=FlatStyle.Flat,UseVisualStyleBackColor=false,Cursor=Cursors.Hand,Font=FontAt(15,true)};
   b.FlatAppearance.BorderSize=1;
   Action paint=()=>{b.BackColor=!b.Enabled?Bg:primary?Blue:Color.White;b.ForeColor=!b.Enabled?Muted:primary?Color.White:color;b.FlatAppearance.BorderColor=!b.Enabled?Line:primary?Blue:color==Red?Color.FromArgb(221,175,175):Color.FromArgb(175,191,207);};
   b.EnabledChanged+=(s,e)=>paint();paint();b.Click+=(s,e)=>act();win.Controls.Add(b);return b;
 }
 App(string initial){
  if(initial!="preview")foreach(var a in Actions)events[a]=new EventWaitHandle(false,EventResetMode.AutoReset,Id+a);
  foreach(var c in new[]{Slate,Teal,Red,Amber})icons[c]=Mark(c,"status");
  using(var screen=Graphics.FromHwnd(IntPtr.Zero))scale=screen.DpiX/96f;
  var area=Screen.PrimaryScreen.WorkingArea;
  scale=Math.Min(scale, Math.Min((area.Width-24)/556f,(area.Height-90)/456f));
  scale=Math.Max(.85f,scale);
  win.AutoScaleMode=AutoScaleMode.None;win.Text="Super-agent  总控面板";win.ClientSize=new Size(U(556),U(456));win.StartPosition=FormStartPosition.CenterScreen;win.FormBorderStyle=FormBorderStyle.FixedSingle;win.MaximizeBox=false;win.BackColor=Color.White;win.Icon=icons[Teal];
  win.FormClosing+=(s,e)=>{if(!quitting&&e.CloseReason==CloseReason.UserClosing){e.Cancel=true;win.Hide();}};
  var selector=new ComboBox{DropDownStyle=ComboBoxStyle.DropDownList,Left=U(26),Top=U(21),
    Width=U(231),DropDownWidth=U(370),Font=FontAt(16,true),ForeColor=Ink};
  selector.AccessibleName="选择实例";
  selector.Items.AddRange(instances);
  selector.SelectedIndex=0;
  win.Controls.Add(selector);
  endpoint=TextAt("",268,19,142,32,14,Muted,false);
  badge=TextAt("",411,19,119,32,14,Teal,true);badge.TextAlign=ContentAlignment.MiddleCenter;
  Rule(26,65,504,1);
  title=TextAt("",24,80,503,42,26,Ink,true);
  caption=TextAt("",26,125,505,30,14,Muted,false);
  string[] names={"运行中","未结束工单","待发回执","已完成"};
  for(int i=0;i<4;i++){
    var name=TextAt(names[i],26+i*126,170,126,34,14,Muted,false);
    values[i]=TextAt("—",26+i*126,204,126,43,25,Ink,true);
    name.TextAlign=ContentAlignment.BottomCenter;values[i].TextAlign=ContentAlignment.MiddleCenter;
    name.BackColor=values[i].BackColor=Bg;
    if(i>0){Rule(26+i*126,184,1,49);win.Controls[win.Controls.Count-1].BringToFront();}
  }
  TextAt("执行账号",26,263,89,28,14,Muted,false);
  account=TextAt("",122,263,144,28,15,Ink,true);
  TextAt("模型",280,263,64,28,14,Muted,false);
  model=TextAt("",347,263,186,28,15,Ink,true);
  TextAt("运行环境",26,294,89,28,14,Muted,false);
  runtime=TextAt("",122,294,410,28,14,Ink,false);
  details=TextAt("",26,327,504,28,14,Muted,false);
  Rule(26,368,504,1);
  start=ButtonAt("启动服务",26,108,Ink,true,()=>Do("start"));
  pause=ButtonAt("暂停接单",146,112,Ink,false,()=>Do(held?"resume":"pause"));
  stop=ButtonAt("安全停机",422,108,Red,false,()=>Do("stop"));
  panel=ButtonAt("打开管理页",270,140,Ink,false,()=>Do("panel"));
  var menu=new ContextMenuStrip();
  menu.Items.Add("查看运行状态",null,(s,e)=>Show());
  panelItem=(ToolStripMenuItem)menu.Items.Add("打开管理面板",null,(s,e)=>Do("panel"));
  menu.Items.Add(new ToolStripSeparator());
  startItem=(ToolStripMenuItem)menu.Items.Add("启动服务",null,(s,e)=>Do("start"));
  pauseItem=(ToolStripMenuItem)menu.Items.Add("暂停接单",null,(s,e)=>Do(held?"resume":"pause"));
  stopItem=(ToolStripMenuItem)menu.Items.Add("安全停机",null,(s,e)=>Do("stop"));
  menu.Items.Add(new ToolStripSeparator());
  menu.Items.Add("退出托盘（不停止服务）",null,(s,e)=>{quitting=true;tray.Visible=false;win.Close();ExitThread();});
  selector.SelectedIndexChanged+=(s,e)=>SelectInstance((Instance)selector.SelectedItem);
  SelectInstance(instances[0]);
  tray.ContextMenuStrip=menu;tray.MouseClick+=(s,e)=>{if(e.Button==MouseButtons.Left)Show();};if(initial=="preview"){Refresh();return;}
  if(instances.Length>1){
    // Require an explicit visible selection before controlling another host.
    startItem.Visible=stopItem.Visible=pauseItem.Visible=panelItem.Visible=false;
  }
  tray.Visible=true;
  timer.Interval=800;timer.Tick+=(s,e)=>{Refresh();foreach(var pair in events)if(pair.Value.WaitOne(0))Do(instances.Length>1?"status":pair.Key);};timer.Start();Refresh();Do(initial);
 }
 void Show(){win.Show();win.WindowState=FormWindowState.Normal;win.Activate();}
 void Tip(string msg){tray.ShowBalloonTip(4500,current.name,msg,ToolTipIcon.Info);}
 void Refresh(){
  try{
    var report=Root+@"\review\host-status.json";
    var r=File.Exists(report)?Read(report):null;
    if(r==null && (File.Exists(report) || current.legacy || !Directory.Exists(Control) || File.Exists(Control+"status.json") ||
       !File.Exists(Path.Combine(Root,"host-pins.json"))))throw new IOException();
    if(r!=null&&!current.legacy&&(Get(r,"instance")!=current.id||Num(r,"port")!=current.port))throw new InvalidDataException();
    pid=(int)Num(r,"hostPid");live=false;uncertain=false;
    desktop=false;
    long processTime=0;
    if(pid>0 && Get(r,"phase")=="running")try{using(var p=Process.GetProcessById(pid)){
      string exe=p.MainModule.FileName;
      desktop=String.Equals(exe,Path.Combine(current.desktopRoot,"DeepSeek Harness.exe"),StringComparison.OrdinalIgnoreCase);
      live=desktop || (p.ProcessName=="node" && String.Equals(exe,current.node,StringComparison.OrdinalIgnoreCase));
      processTime=new DateTimeOffset(p.StartTime).ToUnixTimeMilliseconds();
    }}catch(ArgumentException){}
    var status=File.Exists(Control+"status.json")?Read(Control+"status.json"):null;
    generation=Num(status,"started");
    bool identity=current.legacy ? Get(status,"instance")=="" :
      Get(status,"instance")==current.id && Num(status,"port")==current.port;
    valid=live && identity && generation>=processTime && generation<=Num(status,"at") && Num(status,"pid")==pid && Now-Num(status,"at")<12500 && Now>=Num(status,"at");
    if(valid)startedLocal=0;
    starting=!valid && ((startedLocal>0 && Now-startedLocal<120000) || (live && Get(r,"phase")=="running" && DateTime.TryParse(Get(r,"startedUtc"),out bootTime) && (DateTime.Now-bootTime).TotalSeconds<120));
    var reported=Get(r,"phase");
    if(!current.legacy && (reported=="failed-preflight" || reported=="failed-exit"))starting=false;
    uncertain=!valid && !starting && (live || (r!=null && reported!="exited"));
    phase=valid?Get(status,"phase"):starting?"opening":uncertain?"fault":"off";
    draining=phase=="draining";held=phase=="hold"||draining;
    var color=phase=="ready"?Teal:phase=="off"?Slate:phase=="error"||phase=="fault"?Red:Amber;
    string label=phase=="ready"?"正在接单":phase=="opening"?"正在启动":phase=="starting"?"等待 GitHub 轮询":phase=="off"?"服务已停止":phase=="draining"?"等待任务完成":phase=="hold"?"已暂停接单":phase=="disabled"?"接单已停用":phase=="error"?"组件需要检查":"需要检查启动状态";
    tray.Icon=icons[color];tray.Text=current.id+" · "+label;title.ForeColor=Ink;
    badge.Text=valid?"●  宿主在线":starting?"●  启动中":uncertain?"●  状态异常":File.Exists(Control+"hold")?"●  接单暂停":"●  已离线";
    badge.ForeColor=valid?Color.FromArgb(0,101,77):uncertain?Red:Slate;
    badge.BackColor=valid?Color.FromArgb(224,246,239):uncertain?Color.MistyRose:!starting&&File.Exists(Control+"hold")?Color.FromArgb(255,241,213):Bg;
    if(title.Text!=label)title.Text=label;
    string[] metric={"running","open","waiting","ended"};
    for(int i=0;i<4;i++)values[i].Text=valid?Num(status,metric[i]).ToString():"—";
    account.Text=valid?Get(status,"agent"):"—";
    var modelId=Get(status,"model");
    model.Text=valid?(modelId=="deepseek-flash"?"DeepSeek Flash":modelId):"—";
    runtime.Text=valid?(desktop?"桌面客户端 CLI":"独立 CLI")+"     PID "+pid:"Windows 本机    ·    手动启动";
    details.Text=valid?"待处理线程  "+Num(status,"threads")+"       后台操作  "+(Get(status,"effects")=="True"?"有":"无")+"       端口  "+current.port:"DSH profile    "+current.profile;
    caption.Text=draining?"等待工单和回执完成，恢复接单可取消停机。":valid&&Get(status,"review")=="True"?"停机受阻，请在 Web 面板检查未完成工单和待发回执。":uncertain?"请检查实例 review 目录内的 host-status.json。":phase=="off"?(File.Exists(Control+"hold")?"启动后仍暂停接单，确认服务正常后可手动恢复。":"关闭窗口只隐藏到托盘。停止服务请选择安全停机。"):held?"不接收新指令，已接工单仍可执行和回帖。":phase=="ready"?"按当前实例的来源、触发规则和发令名单接单。":phase=="error"?"请在 Web 面板查看异常组件。":"请等待宿主和 GitHub 连接就绪。";
    if(!current.legacy && reported=="failed-preflight")
      caption.Text="启动前检查未通过，请核对实例清单、文件版本和目录。";
    start.Enabled=startItem.Enabled=!live&&!starting&&(!uncertain||reported=="failed-preflight");
    webEnabled=valid&&desktop&&Get(status,"webState")!="";
    if(webSent>0 && (!valid || generation>webSent))webSent=0;
    if(webSent>0){
      var state=Num(status,"webAt")==webSent?Get(status,"webState"):"";
      if(state=="sent"){webSent=0;Tip("已交给默认浏览器，请在浏览器中查看管理页。");}
      else if(state=="failed"||Now-webSent>23000){webSent=0;Tip("管理页未能打开，请检查默认浏览器和宿主状态。");}
      else caption.Text="正在通过本机 DSH 登录入口打开管理页…";
    }
    panel.Enabled=panelItem.Enabled=webEnabled&&!draining&&webSent==0;
    stop.Enabled=stopItem.Enabled=valid&&!draining;
    pause.Enabled=pauseItem.Enabled=valid&&phase!="disabled";
    pause.Text=pauseItem.Text=held?"恢复接单":"暂停接单";
    if(stopSent>0&&!live&&!starting&&phase=="off"){Tip("宿主已退出。");stopSent=0;}
    if(last!=phase&&last!=""&&(phase=="fault"||phase=="error"||phase=="ready"))Tip(label);
    last=phase;
  }catch{valid=false;live=true;uncertain=true;title.Text="状态暂不可用";
    foreach(var value in values)value.Text="—";
    account.Text=model.Text=runtime.Text=details.Text="—";
    caption.Text="请检查所选实例的控制目录、启动清单和宿主状态。";
    badge.Text="●  状态未知";badge.ForeColor=Red;badge.BackColor=Color.MistyRose;tray.Text=current.id+" · 状态未知";
    start.Enabled=stop.Enabled=pause.Enabled=panel.Enabled=false;startItem.Enabled=stopItem.Enabled=pauseItem.Enabled=panelItem.Enabled=false;title.ForeColor=Red;tray.Icon=icons[Red];}
 }
 DateTime bootTime;
 void Do(string action){
  try{
   var seenPid=pid;
   var seenGeneration=generation;
   Refresh();
   if(action=="tray")return;
   if(action=="status"){Show();return;}
   if(action=="start"){
     if(!start.Enabled){Show();return;}
     string script=current.legacy?Path.Combine(Root,"Flinro-Host.ps1"):Path.Combine(Home,"SuperAgent-Host.ps1");
     if(!File.Exists(current.pwsh)||!File.Exists(script))throw new IOException();
     var args="-NoProfile -NonInteractive -File \""+script+"\"";
     if(!current.legacy)args+=" -InstanceId "+current.id+" -RegistryHash "+registryHash;
     var info=new ProcessStartInfo(current.pwsh,args){UseShellExecute=false,CreateNoWindow=true,WindowStyle=ProcessWindowStyle.Hidden,WorkingDirectory=current.legacy?Path.Combine(Root,"home"):Root};
     using(var started=Process.Start(info)){} startedLocal=Now;Refresh();Show();return;
   }
   if(valid && (pid!=seenPid || generation!=seenGeneration)){Show();Tip("宿主已切换，请确认状态后重试。");return;}
   if(!valid){Show();Tip(live?"尚未收到有效心跳，未强制结束任何进程。":"服务未启动。");return;}
   if(action=="panel"){
     if(draining||!webEnabled){Show();Tip("当前宿主尚未就绪，暂时无法打开管理页。");return;}
     string target=Control+"web-request.json";
     string part=Control+"web-"+Guid.NewGuid().ToString("N")+".tmp";
     long when=Now;
     File.WriteAllText(part,Json.Serialize(new {instance=current.id,action="panel",pid=pid,started=generation,at=when}),new UTF8Encoding(false));
     if(File.Exists(target))File.Replace(part,target,null);else File.Move(part,target);
     webSent=when;Refresh();return;
   }
   if(action=="stop"||action=="pause"||action=="resume"){
     if((action=="resume" && !held)||(action=="pause" && (held||phase=="disabled"))){Show();return;}
     if(draining&&action!="resume"){Show();return;}
     string temp=Control+"request."+Guid.NewGuid().ToString("N")+".tmp";
     File.WriteAllText(temp,Json.Serialize(new {instance=current.id,action=action,pid=pid,started=generation,at=Now}),new UTF8Encoding(false));
     string req=Control+"request.json";
     if(File.Exists(req))File.Replace(temp,req,null);else File.Move(temp,req);
     if(action=="stop")stopSent=Now;else if(action=="resume")stopSent=0;
     Show();caption.Text="操作已提交，正在等待宿主确认。";
   }
  }catch{Show();Tip("操作没有完成，请检查启动条件和管理文件。");}
 }
 protected override void ExitThreadCore(){timer.Stop();tray.Visible=false;tray.Dispose();foreach(var ev in events.Values)ev.Dispose();foreach(var icon in icons.Values)icon.Dispose();base.ExitThreadCore();}
}
